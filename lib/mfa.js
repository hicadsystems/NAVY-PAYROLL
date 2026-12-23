"use strict";
// ============================================================================
// lib/mfa.js
//
// The second sign-in step for administrators.
//
//   level 1 (email)   a code sent to the registered e-mail address
//   level 2 (strong)  authenticator app, or a one-time recovery code
//
// Which level a person needs comes from their role (lib/access/store.js) and
// from EMOL_ADMIN. The login token carries { mfa, mfa_at } once it is done, and
// every administrator route checks it (lib/access/guard.js).
//
// Authenticator secrets are encrypted with MFA_KEY. Codes work once. Five wrong
// tries lock the second step for 15 minutes.
//
// No passkeys: people open the system by IP address, where browsers refuse them.
// ============================================================================

const crypto = require("crypto");
const config = require("../config");
const store = require("./access/store");
const { fetchEmolRoles } = require("../middware/emolumentAuth");

const { t, q, NONE, EMAIL, STRONG } = store;
const MAX_FAILS = 5, LOCK_S = 15 * 60, EMAIL_S = 10 * 60, RESEND_S = 60;
const now = () => Math.floor(Date.now() / 1000);
const derive = (label) => crypto.createHmac("sha256", String(process.env.MFA_KEY || config.jwt.secret)).update(label).digest();

// ── State ───────────────────────────────────────────────────────────────────
async function row(userId) {
  await q(`INSERT IGNORE INTO ${t("user_mfa")} (user_id) VALUES (?)`, [userId]);
  return (await q(`SELECT * FROM ${t("user_mfa")} WHERE user_id = ?`, [userId]))[0];
}
const set = (userId, fields) =>
  q(`UPDATE ${t("user_mfa")} SET ${Object.keys(fields).map((k) => `${k} = ?`).join(", ")} WHERE user_id = ?`, [...Object.values(fields), userId]);

// Finance and Central Pay Officers approve forms and can reach other people's
// contact details: an e-mailed code.
const emolLevel = (role) => ({ EMOL_ADMIN: STRONG, FO: EMAIL, CPO: EMAIL })[role] || NONE;

/** The level this person needs: 0, 1 or 2. */
async function required(userId) {
  const access = await store.load(userId);
  if (access.mfa === STRONG) return STRONG;
  const roles = await fetchEmolRoles(userId);
  if (roles.some((r) => r.role === "EMOL_ADMIN")) return STRONG;
  return Math.max(access.active ? access.mfa : NONE, ...roles.map((r) => emolLevel(r.role)));
}

/** Does this (verified) token carry the level, and was it done since any reset? */
async function satisfied(token, level) {
  if (!level) return true;
  if (!token || !(Number(token.mfa) >= level)) return false;
  const r = (await q(`SELECT reset_at FROM ${t("user_mfa")} WHERE user_id = ?`, [token.user_id]))[0];
  return !!r && Number(token.mfa_at || 0) >= Number(r.reset_at);
}

/** Has an authenticator app: the e-mail code is then not accepted. */
const hasApp = async (userId) => !!(await row(userId)).totp_secret;

// ── Wrong tries: counted before the check, in one statement ─────────────────
async function takeTry(userId) {
  await row(userId);
  const n = now();
  await q(`UPDATE ${t("user_mfa")} SET fails = 0, locked_until = 0 WHERE user_id = ? AND locked_until > 0 AND locked_until <= ?`, [userId, n]);
  const r = await q(
    `UPDATE ${t("user_mfa")} SET locked_until = IF(fails + 1 >= ?, ?, 0), fails = fails + 1 WHERE user_id = ? AND locked_until = 0`,
    [MAX_FAILS, n + LOCK_S, userId]);
  return r.affectedRows > 0;
}
const clearTries = (userId) => set(userId, { fails: 0, locked_until: 0 });

// ── Authenticator app (RFC 6238: SHA-1, 6 digits, 30 s) ─────────────────────
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf) {
  let bits = "", out = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
function totpAt(secret, step) {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", secret).update(c).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** The time step the code belongs to (one either side allowed), or 0. */
function totpStep(secret, code) {
  if (!/^\d{6}$/.test(code)) return 0;
  const s = Math.floor(now() / 30);
  for (const d of [0, -1, 1]) if (same(totpAt(secret, s + d), code)) return s + d;
  return 0;
}
function seal(buf, userId) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", derive("totp"), iv).setAAD(Buffer.from(String(userId).toUpperCase()));
  const x = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), x]).toString("base64");
}
function open(text, userId) {
  const b = Buffer.from(text, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", derive("totp"), b.subarray(0, 12)).setAAD(Buffer.from(String(userId).toUpperCase()));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
async function totpStart(userId) {
  const secret = crypto.randomBytes(20);
  await row(userId);
  await set(userId, { totp_pending: seal(secret, userId) });
  const key = base32(secret);
  const issuer = process.env.MFA_ISSUER || "Navy Payroll";
  return { key, uri: `otpauth://totp/${encodeURIComponent(`${issuer}:${userId}`)}?secret=${key}&issuer=${encodeURIComponent(issuer)}` };
}
async function totpConfirm(userId, code) {
  const r = await row(userId);
  if (!r.totp_pending) return false;
  const step = totpStep(open(r.totp_pending, userId), code);
  if (!step) return false;
  await set(userId, { totp_secret: r.totp_pending, totp_pending: null, totp_last_step: step });
  return true;
}
async function totpVerify(userId, code) {
  const r = await row(userId);
  if (!r.totp_secret) return false;
  const step = totpStep(open(r.totp_secret, userId), code);
  if (!step) return false;
  // A code already used, or an older one, is refused; two at once: one wins.
  const u = await q(`UPDATE ${t("user_mfa")} SET totp_last_step = ? WHERE user_id = ? AND totp_last_step < ?`, [step, userId, step]);
  return u.affectedRows === 1;
}

// ── E-mail code ─────────────────────────────────────────────────────────────
const emailHash = (userId, code) => crypto.createHmac("sha256", derive("email")).update(`${String(userId).toUpperCase()}:${code}`).digest("hex");
/** { code } to send, or { wait: seconds }. */
async function emailStart(userId) {
  await row(userId);
  const n = now();
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  const u = await q(
    `UPDATE ${t("user_mfa")} SET email_hash = ?, email_expires = ?, email_sent = ? WHERE user_id = ? AND email_sent <= ?`,
    [emailHash(userId, code), n + EMAIL_S, n, userId, n - RESEND_S]);
  return u.affectedRows ? { code } : { wait: RESEND_S };
}
/** The code could not be sent: drop it, so another can be asked for at once. */
const emailNotSent = (userId, code) =>
  q(`UPDATE ${t("user_mfa")} SET email_hash = NULL, email_expires = 0, email_sent = 0 WHERE user_id = ? AND email_hash = ?`,
    [userId, emailHash(userId, code)]);
async function emailVerify(userId, code) {
  const u = await q(`UPDATE ${t("user_mfa")} SET email_hash = NULL WHERE user_id = ? AND email_hash = ? AND email_expires > ?`,
    [userId, emailHash(userId, code), now()]);
  return u.affectedRows === 1;
}

// ── Recovery codes ──────────────────────────────────────────────────────────
const recHash = (userId, code) => crypto.createHmac("sha256", derive("recovery")).update(`${String(userId).toUpperCase()}:${code}`).digest("hex");
const recClean = (c) => String(c).toUpperCase().replace(/[^A-Z2-7]/g, "");
async function recoveryNew(userId) {
  await q(`DELETE FROM ${t("user_mfa_recovery")} WHERE user_id = ?`, [userId]);
  const codes = Array.from({ length: 10 }, () => base32(crypto.randomBytes(10)));
  for (const c of codes) await q(`INSERT INTO ${t("user_mfa_recovery")} (user_id, code_hash) VALUES (?, ?)`, [userId, recHash(userId, c)]);
  return codes.map((c) => c.match(/.{4}/g).join("-"));
}
async function recoveryVerify(userId, code) {
  const u = await q(`UPDATE ${t("user_mfa_recovery")} SET used_at = NOW() WHERE user_id = ? AND code_hash = ? AND used_at IS NULL`, [userId, recHash(userId, recClean(code))]);
  return u.affectedRows === 1;
}
const recoveryLeft = async (userId) =>
  Number((await q(`SELECT COUNT(*) AS n FROM ${t("user_mfa_recovery")} WHERE user_id = ? AND used_at IS NULL`, [userId]))[0].n);

/** Forget everything, and end the second step of every login they have open. */
async function reset(userId) {
  await row(userId);
  await q(`DELETE FROM ${t("user_mfa_recovery")} WHERE user_id = ?`, [userId]);
  await set(userId, { totp_secret: null, totp_pending: null, totp_last_step: 0, email_hash: null, email_sent: 0, fails: 0, locked_until: 0, reset_at: now() + 1 });
}

module.exports = {
  NONE, EMAIL, STRONG, emolLevel, now, derive, required, satisfied, hasApp,
  takeTry, clearTries, totpStart, totpConfirm, totpVerify, totpAt, emailStart, emailNotSent, emailVerify,
  recoveryNew, recoveryVerify, recoveryLeft,
  reset,
};
