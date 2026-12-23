"use strict";
// ============================================================================
// routes/auth/mfa.js  →  /auth/mfa
//
// The second sign-in step. It works on the login token from /auth/users/
// pre-login (before a payroll class is chosen) and answers with a new token
// that says the step is done.
//
// Setting up an authenticator needs an e-mailed code first,
// so a stolen password alone cannot register the thief's phone.
// ============================================================================

const express = require("express");
const jwt = require("jsonwebtoken");
const QRCode = require("qrcode");
const router = express.Router();
const config = require("../../config");
const verifyToken = require("../../middware/authentication");
const limits = require("../../middware/authLimits");
const mfa = require("../../lib/mfa");
const store = require("../../lib/access/store");
const audit = require("../../lib/auditTrail");
const pageCookie = require("../../lib/pageCookie");
const { text } = require("../../lib/passwordReset");

const ENROL_KEY = mfa.derive("enrol ticket");
const fail = (res, status, code, message) => res.status(status).json({ code, error: message, message });
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error("❌ MFA:", err.message);
    if (!res.headersSent) fail(res, 400, "FAILED", "That did not work. Please try again.");
  }
};
const log = (req, action, status = 200, target = req.user_id) => audit.record(req, { action, status, target }).catch((e) => console.error("Audit trail:", e.message));

router.use(verifyToken);

/** Count the try, run the check, answer when it is wrong. True when right. */
async function attempt(req, res, what, check) {
  if (!(await mfa.takeTry(req.user_id))) {
    fail(res, 429, "LOCKED", "Too many wrong codes. Try again in 15 minutes.");
    return false;
  }
  let ok = false;
  try { ok = await check(); } catch (err) { console.error(`MFA ${what}:`, err.message); }
  if (!ok) {
    await log(req, `2FA failed (${what})`, 401);
    fail(res, 422, "WRONG_CODE", "That code was not accepted. Try again.");
    return false;
  }
  await mfa.clearTries(req.user_id);
  return true;
}

/** Answer with a token that carries the finished step. */
async function finish(req, res, level, what, extra = {}) {
  const { iat, exp, ...payload } = req.token_payload;
  Object.assign(payload, { mfa: level, mfa_at: mfa.now() + 1 });
  const token = jwt.sign({ ...payload, exp }, config.jwt.secret);
  await store.q(`UPDATE ${store.t("hr_employees")} SET token = ? WHERE Empl_ID = ?`, [token, req.user_id]);
  pageCookie.setFrom(req, res, payload, Math.max(60, exp - mfa.now()));
  await log(req, `signed in with 2FA (${what})`);
  res.json({ ok: true, token, ...extra });
}

const preLoginOnly = (req, res, next) =>
  req.current_class ? fail(res, 409, "SIGN_IN_AGAIN", "Leave payroll and sign in again to do this step.") : next();

/** May this request add or change a factor? */
async function mayEnrol(req) {
  if (await mfa.satisfied(req.token_payload, mfa.STRONG)) return true;
  if (await mfa.hasApp(req.user_id)) return false; // use the one they have
  try {
    const d = jwt.verify(text(req.body && req.body.ticket), ENROL_KEY);
    return d.user_id === req.user_id;
  } catch { return false; }
}
const enrolOnly = wrap2(async (req, res, next) =>
  (await mayEnrol(req)) ? next() : fail(res, 403, "CONFIRM_EMAIL", "Confirm the code sent to your e-mail first."));
function wrap2(fn) { return (req, res, next) => fn(req, res, next).catch((e) => { console.error("❌ MFA:", e.message); fail(res, 500, "FAILED", "Server error"); }); }

async function firstCodes(userId) {
  return (await mfa.recoveryLeft(userId)) ? undefined : mfa.recoveryNew(userId);
}

router.get("/status", wrap(async (req, res) => {
  const need = await mfa.required(req.user_id);
  const app = await mfa.hasApp(req.user_id);
  res.json({
    required: need,
    done: await mfa.satisfied(req.token_payload, need),
    enrol: need === mfa.STRONG && !app,
    totp: app,
    email: need === mfa.EMAIL && !app,
    recovery_left: await mfa.recoveryLeft(req.user_id),
  });
}));

router.post("/email/send", limits.mfaEmail, preLoginOnly, wrap(async (req, res) => {
  const need = await mfa.required(req.user_id);
  if (!need) return fail(res, 400, "NOT_NEEDED", "Your account does not need this step.");
  if (await mfa.hasApp(req.user_id)) return fail(res, 400, "USE_APP", "Use your authenticator app.");
  const [emp] = await store.q(`SELECT email FROM ${store.t("hr_employees")} WHERE Empl_ID = ? LIMIT 1`, [req.user_id]);
  if (!emp || !emp.email) return fail(res, 400, "NO_EMAIL", "There is no e-mail address on your record. Ask an administrator to add one.");
  const r = await mfa.emailStart(req.user_id);
  if (r.wait) return fail(res, 429, "WAIT", "A code was just sent. Wait a minute before asking for another.");
  try {
    await require("../../providers/email.api").sendOTP({ email_address: emp.email, code: r.code });
  } catch (err) {
    console.error("❌ MFA e-mail not sent:", err.message);
    await mfa.emailNotSent(req.user_id, r.code);
    return fail(res, 503, "NOT_SENT", "The code could not be sent. Please try again.");
  }
  const [name, domain] = String(emp.email).split("@");
  res.json({ ok: true, sent_to: `${name.slice(0, 2)}***@${domain}` });
}));

router.post("/email/verify", limits.checkOtp, preLoginOnly, wrap(async (req, res) => {
  const need = await mfa.required(req.user_id);
  if (await mfa.hasApp(req.user_id)) return fail(res, 400, "USE_APP", "Use your authenticator app.");
  if (!(await attempt(req, res, "e-mail code", () => mfa.emailVerify(req.user_id, text(req.body && req.body.code))))) return;
  const ticket = jwt.sign({ user_id: req.user_id }, ENROL_KEY, { expiresIn: "15m" });
  if (need === mfa.EMAIL) return finish(req, res, mfa.EMAIL, "e-mail code", { ticket });
  res.json({ ok: true, ticket });
}));

router.post("/totp/start", preLoginOnly, enrolOnly, wrap(async (req, res) => {
  const { key, uri } = await mfa.totpStart(req.user_id);
  res.json({ key, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) });
}));
router.post("/totp/confirm", limits.checkOtp, preLoginOnly, enrolOnly, wrap(async (req, res) => {
  if (!(await attempt(req, res, "authenticator set-up", () => mfa.totpConfirm(req.user_id, text(req.body && req.body.code))))) return;
  await log(req, "2FA: authenticator app added");
  await finish(req, res, mfa.STRONG, "authenticator app", { recovery_codes: await firstCodes(req.user_id) });
}));
router.post("/totp/verify", limits.checkOtp, preLoginOnly, wrap(async (req, res) => {
  if (await attempt(req, res, "authenticator app", () => mfa.totpVerify(req.user_id, text(req.body && req.body.code)))) await finish(req, res, mfa.STRONG, "authenticator app");
}));

router.post("/recovery/verify", limits.checkOtp, preLoginOnly, wrap(async (req, res) => {
  if (await attempt(req, res, "recovery code", () => mfa.recoveryVerify(req.user_id, text(req.body && req.body.code))))
    await finish(req, res, mfa.STRONG, "recovery code", { recovery_left: await mfa.recoveryLeft(req.user_id) });
}));

// Changing what is set up: only with the strong step done in this login.
const strongOnly = wrap2(async (req, res, next) =>
  (await mfa.satisfied(req.token_payload, mfa.STRONG)) ? next() : fail(res, 403, "MFA_REQUIRED", "Confirm your second sign-in step first."));
router.post("/recovery/new", strongOnly, wrap(async (req, res) => {
  const recovery_codes = await mfa.recoveryNew(req.user_id);
  await log(req, "2FA: new recovery codes");
  res.json({ recovery_codes });
}));
module.exports = router;
