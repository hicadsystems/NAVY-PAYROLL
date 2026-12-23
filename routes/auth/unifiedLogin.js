/**
 * FILE: routes/auth/unifiedLogin.js
 *
 * Unified authentication for ALL personnel:
 *   - 40k+ personnel (payslip, emolument, email)
 *   - Payroll admins (also get can_payroll flag, then go to /users/login for class)
 *   - Emolument officers (DO/FO/CPO)
 *   - Emolument admins
 *
 * Password source: hr_employees.password (single source of truth)
 *
 * Routes:
 *   POST /auth/pre-login              ← replaces /users/pre-login
 *   POST /auth/logout                 ← clears hr_employees token
 *   POST /auth/change-password        ← updates hr_employees + users (sync)
 *   POST /auth/verify-identity ← replaces /users/pre-login/verify-identity
 *   POST /auth/reset-password  ← replaces /users/pre-login/reset-password
 *   POST /auth/set-password    ← same handler as reset-password
 *
 * Setting a password needs the one-time reset_code given out when the e-mailed
 * OTP is confirmed (lib/passwordReset.js), and signs the user out everywhere
 * (lib/passwordSessions.js). Limits: middware/authLimits.js.
 *
 * What stays in /users:
 *   POST /login            — payroll full login (class selection)
 *   POST /logout           — clears payroll users token
 *   POST /refresh          — payroll token refresh
 *   POST /verify-identity  — payroll forgot password (requires class)
 *   POST /reset-password   — payroll forgot password reset (requires class)
 *   GET/POST/PUT/DELETE /  — user CRUD
 *
 * Token structure (pre-login, matches existing verifyToken exactly):
 * {
 *   user_id, full_name, email,
 *   role,           <- payroll role if in users table, else null
 *   primary_class,  <- payroll class NAME if in users table, else null
 *   user_type,      <- PERSONNEL | PAYROLL_ADMIN | EMOL_OFFICER | EMOL_ADMIN
 * }
 *
 * Capabilities are returned in the login response body but NOT
 * embedded in the JWT — they are fetched live from ef_user_roles
 * on every protected request. This prevents stale role data
 * baked into long-lived tokens.
 */

"use strict";

const express = require("express");
const argon = require("argon2");
const crypto = require("crypto");
const router = express.Router();
const jwt = require("jsonwebtoken");
const pool = require("../../config/db");
const verifyToken = require("../../middware/authentication");
const { formatDisplayName, currentDisplayName } = require("../../utils/displayName");
const config = require("../../config");
const TermiiEmailProvider = require("../../providers/email.api");
const sessionLock = require("../../lib/sessionLock");
const passwordSessions = require("../../lib/passwordSessions");
const passwordReset = require("../../lib/passwordReset");
const limits = require("../../middware/authLimits");
const mfa = require("../../lib/mfa");
const pageCookie = require("../../lib/pageCookie");
const { text, serviceNumber } = passwordReset;
const {
  detectFormat,
  hashPassword,
  verifyHashed,
} = require("../../utils/legacyPassword");

const SECRET = config.jwt.secret;
const OFFICERS_DB = () => process.env.DB_OFFICERS || config.databases.officers;

if (!SECRET) throw new Error("JWT_SECRET not set");

// Every refused sign-in gets this one answer, whatever the reason, so it does
// not show whether an account exists, has left or has never set a password.
// Someone who does type the account's own password is told what is in the way.
const INVALID_LOGIN =
  "Invalid Service Number or password. If you have not set a password yet, use the 'First Time?' option.";
const USE_FIRST_TIME = "Use the 'First Time?' option to change your password.";

// Checked when there is no argon2 hash to check, so that every sign-in costs
// one argon2 check and the time taken gives nothing away either.
const DUMMY_HASH = argon.hash(crypto.randomBytes(16).toString("hex"));

/**
 * Check a typed password against whatever hr_employees.password holds, always
 * with exactly one argon2 check. `stored` may be missing.
 * @returns {Promise<{ok: boolean, format: string, needsRehash: boolean}>}
 */
async function checkPassword(password, stored) {
  const format = detectFormat(stored);
  if (format === "argon2") return verifyHashed(password, stored);
  await argon.verify(await DUMMY_HASH, password).catch(() => {});
  if (format === "plaintext") {
    const h = (s) => crypto.createHash("sha256").update(String(s)).digest();
    return { ok: crypto.timingSafeEqual(h(stored), h(password)), format, needsRehash: false };
  }
  // md5, ASP.NET Identity; false for the rest. A damaged hash is just wrong.
  return verifyHashed(password, stored).catch(() => ({ ok: false, format, needsRehash: false }));
}

function generateOtp() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

// ─────────────────────────────────────────────────────────────
// POST /auth/pre-login
// Replaces: POST /users/pre-login
//
// All personnel use this. Password checked against hr_employees.
// Returns capabilities so frontend can render the correct dashboard.
// Payroll admins additionally call POST /api/users/login for class.
// ─────────────────────────────────────────────────────────────
router.post("/pre-login", limits.login, async (req, res) => {
  const user_id = text(req.body?.user_id);
  const password = text(req.body?.password);

  // serviceNumber(): refuse spellings the per-service-number limit cannot see
  if (!serviceNumber(user_id) || !password) {
    return res
      .status(400)
      .json({ error: "Service Number and password are required" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    // ── 1. Verify against hr_employees ───────────────────────
    const [empRows] = await pool.query(
      `SELECT
         Empl_ID, Surname, OtherName, Title,
         email, gsm_number, payrollclass,
         password, force_change, exittype, DateLeft
       FROM hr_employees
       WHERE Empl_ID = ?
       LIMIT 1`,
      [user_id],
    );

    const emp = empRows[0]; // undefined for an unknown service number
    const stored = emp && emp.password;

    // argon2 -> verify; md5/identity(PBKDF2) -> verify, then rehash below;
    // plaintext -> untrusted, only ever leads to the first-time flow.
    const { ok, format, needsRehash } = await checkPassword(password, stored);

    if (emp && format === "plaintext" && !emp.force_change) {
      // Not awaited: the wait would tell these accounts apart
      pool
        .query("UPDATE hr_employees SET force_change = 1 WHERE Empl_ID = ?", [user_id])
        .catch((e) => console.error(`[pre-login] ${user_id}: could not flag:`, e.message));
    }

    if (!emp || !ok) return res.status(401).json({ error: INVALID_LOGIN });

    // From here on the caller knows the password.
    if (passwordReset.hasLeft(emp)) {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }
    if (emp.force_change || format === "plaintext") {
      return res.status(401).json({ error: USE_FIRST_TIME });
    }

    // ── Verify-and-rehash: upgrade a verified legacy (md5/PBKDF2) hash to
    //    argon2 in place. Transparent to the user; runs once per account.
    if (needsRehash) {
      try {
        const upgraded = await hashPassword(password);
        await pool.query(
          // password_changed_at stays: same password, so no one is signed out
          "UPDATE hr_employees SET password = ? WHERE Empl_ID = ?",
          [upgraded, user_id],
        );
      } catch (err) {
        // Non-fatal: the user still authenticated. Log and continue.
        console.error(`Rehash failed for ${user_id}:`, err);
      }
    }

    // ── 2. Resolve capabilities (3 parallel queries) ─────────
    const capabilities = await resolveCapabilities(user_id);

    // ── 3. Determine user type ────────────────────────────────
    let userType = "PERSONNEL";
    if (capabilities.emol_roles.includes("EMOL_ADMIN")) userType = "EMOL_ADMIN";
    else if (capabilities.can_payroll) userType = "PAYROLL_ADMIN";
    else if (capabilities.emol_roles.length > 0) userType = "EMOL_OFFICER";

    // ── 4. Build full name ────────────────────────────────────
    // "Rank Surname O." (utils/displayName.js, shared with the dashboard)
    const full_name = formatDisplayName(emp);

    // ── 5. Pull payroll role + class if admin ─────────────────
    // Keeps token compatible with existing verifyToken middleware
    let payrollRole = null;
    let primaryClass = null;

    if (capabilities.can_payroll) {
      const [pRows] = await pool.query(
        "SELECT user_role, primary_class FROM users WHERE user_id = ? LIMIT 1",
        [user_id],
      );
      if (pRows.length) {
        payrollRole = pRows[0].user_role;
        // The class name, not the internal database name some accounts hold
        const [cls] = await pool.query(
          "SELECT classname FROM py_payrollclass WHERE db_name = ? OR classname = ? LIMIT 1",
          [pRows[0].primary_class, pRows[0].primary_class],
        );
        primaryClass = cls.length ? cls[0].classname : null;
      }
    }

    // ── 6. Issue pre-login JWT ────────────────────────────────
    const tokenPayload = {
      user_id,
      full_name,
      name: `${emp.Surname?.trim()} ${emp.OtherName?.trim() || ""}`.trim(),
      rank: emp.Title?.trim()?.toUpperCase()?.replace(/\./g, ""), // e.g. "CPT" from "Capt."
      email: emp.email || null,
      role: payrollRole, // null for non-payroll
      primary_class: primaryClass, // null for non-payroll
      user_type: userType,
    };

    const token = jwt.sign(tokenPayload, SECRET, { expiresIn: "8h" });

    // ── 7. Persist token to hr_employees ─────────────────────
    await pool.query("UPDATE hr_employees SET token = ? WHERE Empl_ID = ?", [
      token,
      user_id,
    ]);

    // ── 8. Fetch available classes for payroll admins ─────────
    let available_classes = [];
    if (capabilities.can_payroll) {
      const [cRows] = await pool.query(
        `SELECT classname FROM py_payrollclass
         WHERE status = 'active' ORDER BY db_name ASC`,
      );
      // Names only, as GET /classes: /api/users/login takes the name
      available_classes = cRows.map((c) => ({ id: c.classname, name: c.classname }));
    }

    pageCookie.setFrom(req, res, tokenPayload, 8 * 3600);
    // Administrators finish at /auth/mfa before any administrator route opens.
    // If that cannot be read, staff still sign in: administrator routes check
    // it again for themselves and stay shut.
    const mfaRequired = await mfa.required(user_id).catch((e) => {
      console.error("⛔ 2FA check failed (has the Phase 2 migration run?):", e.message);
      return 0;
    });

    console.log(`✅ Pre-login: ${user_id} (${userType})`);

    return res.json({
      message: "✅ Pre-login successful",
      token,
      mfa_required: mfaRequired > 0,
      user: {
        user_id,
        full_name,
        email: emp.email || null,
        role: payrollRole,
        primary_class: primaryClass,
        user_type: userType,
        force_change: emp.force_change === 1,
      },
      capabilities,
      available_classes,
    });
  } catch (err) {
    console.error("❌ Pre-login error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/logout
// Clears token from hr_employees.
// Payroll logout (users.token) is handled by POST /api/users/logout.
// ─────────────────────────────────────────────────────────────
// CURRENT DISPLAY NAME
// The name in the token is fixed at login; this reads hr_employees now so
// the greeting and header follow a rank or name change straight away.
router.get("/me/display-name", verifyToken, async (req, res) => {
  const full_name = await currentDisplayName(req.user_id, req.user_fullname);
  res.json({ user_id: req.user_id, full_name });
});

router.post("/logout", async (req, res) => {
  pageCookie.clear(res);
  const bearerHeader = req.headers["authorization"];
  const token = bearerHeader?.startsWith("Bearer ")
    ? bearerHeader.split(" ")[1]
    : null;

  if (!token) return res.status(204).send();

  try {
    let decoded;
    try {
      decoded = jwt.verify(token, SECRET);
    } catch {
      return res.status(204).send();
    }

    pool.useDatabase(OFFICERS_DB());
    await pool.query("UPDATE hr_employees SET token = NULL WHERE Empl_ID = ?", [
      decoded.user_id,
    ]);
    return res.status(204).send();
  } catch (err) {
    console.error("❌ Auth logout error:", err);
    return res.status(204).send();
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/change-password
// Updates hr_employees.password (source of truth).
// Syncs to users.password so payroll full login still works.
// ─────────────────────────────────────────────────────────────
router.post("/change-password", async (req, res) => {
  const bearerHeader = req.headers["authorization"];
  const token = bearerHeader?.startsWith("Bearer ")
    ? bearerHeader.split(" ")[1]
    : null;

  if (!token) return res.status(401).json({ error: "Token required" });

  let decoded;
  try {
    decoded = jwt.verify(token, SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  const { old_password, new_password } = req.body || {};

  if (!old_password || !new_password)
    return res
      .status(400)
      .json({ error: "old_password and new_password are required" });
  if (typeof old_password !== "string" || typeof new_password !== "string")
    return res.status(400).json({ error: "Passwords must be text" });
  if (new_password.length < 6)
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  if (old_password === new_password)
    return res
      .status(400)
      .json({ error: "New password must differ from current password" });

  // Wrong passwords count together with those on the lock screen.
  if (sessionLock.retryAfterMs(decoded.user_id) > 0)
    return res.status(429).json({
      error: "Too many wrong passwords. Try again in a few minutes.",
      reason: "rate_limited",
    });

  try {
    if (await passwordSessions.isRevoked(decoded))
      return res.status(401).json({ error: "Invalid or expired token" });

    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      "SELECT password FROM hr_employees WHERE Empl_ID = ? LIMIT 1",
      [decoded.user_id],
    );

    if (!rows.length || !(await argon.verify(rows[0].password, old_password))) {
      sessionLock.recordFail(decoded.user_id);
      return res.status(401).json({ error: "Current password is incorrect" });
    }
    sessionLock.clearFails(decoded.user_id);

    const newPwdhash = await argon.hash(new_password);
    const changed = passwordSessions.nowSeconds();

    await pool.query(
      `UPDATE hr_employees
       SET password = ?, force_change = 0, password_changed_at = FROM_UNIXTIME(?),
           reset_hash = NULL, reset_expires_at = NULL, token = NULL
       WHERE Empl_ID = ?`,
      [newPwdhash, changed, decoded.user_id],
    );
    passwordSessions.passwordChanged(decoded.user_id, changed);

    return res.json({
      message: "Password changed successfully. Please sign in again.",
    });
  } catch (err) {
    console.error("❌ Change password error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/verify-identity
// Replaces: POST /users/pre-login/verify-identity
// No class required — checks hr_employees directly.
// ─────────────────────────────────────────────────────────────
router.post("/verify-identity", (req, res) => {
  // First-time setup now uses a one-time code sent to the registered email
  // (POST /forgot-password-otp), not the bank account number, which is printed
  // on payslips.
  return res.status(400).json({
    reason: "use_email",
    error:
      "First-time setup now uses your registered email. Choose 'First Time?' and enter your Service Number and email to receive a code.",
  });
});

// ─────────────────────────────────────────────────────────────
// POST /auth/users/forgot-password-otp  { user_id, email }
// Also the first-time set-up. E-mails a 6-digit code (Termii).
// The answer is always the same, and given before the code is sent, so neither
// a mail failure nor the time it takes shows whether the account exists.
// ─────────────────────────────────────────────────────────────
router.post("/forgot-password-otp", limits.forgotPassword, async (req, res) => {
  const user_id = serviceNumber(req.body?.user_id);
  const email = text(req.body?.email);

  if (!user_id || !email) {
    return res.status(400).json({ error: "All fields are required" });
  }

  const genericRes = {
    message:
      "If an account matching that information exists, a code will be sent to the associated email to set your password.",
    user_id,
  };

  let emp = null;
  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, email, exittype, DateLeft
       FROM hr_employees WHERE Empl_ID = ? AND email = ? LIMIT 1`,
      [user_id, email],
    );

    // No match, OR account deactivated — identical response either way.
    if (!rows.length || passwordReset.hasLeft(rows[0])) {
      console.warn(`[forgot-password-otp] no match or inactive: ${user_id}`);
      return res.json(genericRes);
    }

    emp = rows[0];

    // Generate code + hash
    const rawToken = generateOtp();
    const tokenHash = passwordReset.otpHash(emp.Empl_ID, rawToken);
    const expiresAt = passwordReset.inMinutes(passwordReset.OTP_MINUTES);

    // Persist — overwrites any prior pending token for this user
    await pool.query(
      `UPDATE hr_employees
       SET reset_hash = ?, reset_expires_at = ?
       WHERE Empl_ID = ?`,
      [tokenHash, expiresAt, emp.Empl_ID],
    );

    passwordReset.clearOtpAttempts(emp.Empl_ID); // new tries for the new code

    res.json(genericRes);

    await TermiiEmailProvider.sendOTP({
      email_address: emp.email,
      code: rawToken,
    });
    console.log(`✅ Password reset code sent for ${user_id}`);
  } catch (err) {
    console.error("❌ forgot-password-otp error:", err);
    if (res.headersSent) return; // only the send failed; the caller has the answer
    // Before the account was found (database down) everyone gets the error;
    // after that, only a real account could, so the answer stays the same.
    if (emp) return res.json(genericRes);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// ---------------------------------------------------------------------------
// Each failure carries `reason` (missing | invalid | expired | locked |
// rate_limited | server_error) for the pages to word.
// ---------------------------------------------------------------------------
const notValid = (res, reason, extra = {}, status = 400) =>
  res.status(status).json({ valid: false, reason, error: reason, ...extra });

const isInactive = (emp) => passwordReset.hasLeft(emp);

// ---------------------------------------------------------------------------
// PATCH /auth/verify-reset-otp  { user_id, otp }
// Exchanges the e-mailed 6-digit code for a reset_code. After 3 wrong tries an
// address may not try that code again; others still can, so a stranger cannot
// cancel someone's reset. After 30 wrong tries in all the code is cancelled.
// ---------------------------------------------------------------------------
router.patch("/verify-reset-otp", limits.checkOtp, async (req, res) => {
  const user_id = serviceNumber(req.body?.user_id);
  const otp = text(req.body?.otp);
  if (!otp || !user_id) return notValid(res, "missing");

  // Same answers whether or not the service number exists or has an OTP.
  const { left: attempts_left, spent } = passwordReset.takeOtpAttempt(user_id, req.ip);
  if (attempts_left < 0) return notValid(res, "locked");

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, exittype, reset_hash, reset_expires_at, DateLeft
       FROM hr_employees WHERE Empl_ID = ? LIMIT 1`,
      [user_id],
    );

    const emp = rows[0];
    const otpHash = passwordReset.otpHash(user_id, otp);

    if (!emp || isInactive(emp) || emp.reset_hash !== otpHash) {
      if (spent && emp && emp.reset_hash) {
        await pool.query(
          `UPDATE hr_employees SET reset_hash = NULL, reset_expires_at = NULL
           WHERE Empl_ID = ? AND reset_hash = ?`,
          [emp.Empl_ID, emp.reset_hash],
        );
      }
      if (attempts_left > 0 && !spent) return notValid(res, "invalid", { attempts_left });
      return notValid(res, "locked");
    }

    if (passwordReset.expired(emp)) return notValid(res, "expired");

    const code = await passwordReset.issueCode(emp.Empl_ID, otpHash);
    if (!code) return notValid(res, "invalid", { attempts_left });
    passwordReset.clearOtpAttempts(user_id);
    return res.json({ valid: true, user_id: emp.Empl_ID, ...code });
  } catch (err) {
    console.error("❌ verify-reset-otp error:", err);
    return notValid(res, "server_error", {}, 500);
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/set-password     (first login)
// POST /auth/reset-password   (forgot password)
// { user_id, reset_code, new_password }
//
// The only way to set a password without knowing the current one. The service
// number alone is not enough: reset_code proves the OTP was confirmed.
// ─────────────────────────────────────────────────────────────
async function setPasswordWithCode(req, res) {
  const user_id = serviceNumber(req.body?.user_id);
  const reset_code = text(req.body?.reset_code);
  const new_password = req.body?.new_password;

  if (!user_id || typeof new_password !== "string" || !new_password) {
    return res
      .status(400)
      .json({ error: "Service Number and New password are required" });
  }

  const refuse = (reason) =>
    res.status(403).json({
      reason,
      error:
        "Your verification is missing, has expired or was already used. Go to the login page and start again.",
    });

  if (!reset_code) return refuse("code_required");

  if (new_password.length < 6) {
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const codeHash = passwordReset.codeHash(user_id, reset_code);
    const [rows] = await pool.query(
      `SELECT Empl_ID, exittype, reset_expires_at, DateLeft
       FROM hr_employees WHERE Empl_ID = ? AND reset_hash = ? LIMIT 1`,
      [user_id, codeHash],
    );

    const emp = rows[0];
    if (!emp) return refuse("code_invalid");
    if (passwordReset.expired(emp)) return refuse("code_expired");
    if (isInactive(emp)) {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }

    const passwordHash = await argon.hash(new_password);
    const changed = passwordSessions.nowSeconds();

    // Checks the code again and clears it in the same statement, so two
    // requests with one code cannot both succeed.
    const [result] = await pool.query(
      `UPDATE hr_employees
       SET password = ?, reset_hash = NULL, reset_expires_at = NULL, force_change = 0,
           password_changed_at = FROM_UNIXTIME(?), token = NULL
       WHERE Empl_ID = ? AND reset_hash = ?`,
      [passwordHash, changed, emp.Empl_ID, codeHash],
    );
    if (!result.affectedRows) return refuse("code_invalid");

    passwordSessions.passwordChanged(emp.Empl_ID, changed);
    sessionLock.clearFails(emp.Empl_ID);

    console.log(`✅ Password reset completed for ${emp.Empl_ID}`);
    return res.json({ message: "Password reset successful" });
  } catch (err) {
    console.error("❌ set-password error:", err);
    return res.status(500).json({ error: "server_error" });
  }
}

router.post("/reset-password", limits.setPassword, setPasswordWithCode);
router.post("/set-password", limits.setPassword, setPasswordWithCode);

// ─────────────────────────────────────────────────────────────
// HELPER: resolveCapabilities
// Runs 3 parallel DB queries to determine what a user can access.
// Exported so emolumentAuth.js can also call it if needed.
// ─────────────────────────────────────────────────────────────
async function resolveCapabilities(userId) {
  pool.useDatabase(OFFICERS_DB());

  const [[payrollRows], [emolRows], [roleRows]] = await Promise.all([
    pool.query("SELECT user_id FROM users WHERE user_id = ? LIMIT 1", [userId]),
    pool.query(
      "SELECT serviceNumber FROM ef_personalinfos WHERE serviceNumber = ? LIMIT 1",
      [userId],
    ),
    pool.query(
      `SELECT role, scope_type, scope_value
       FROM ef_user_roles WHERE user_id = ? AND is_active = 1`,
      [userId],
    ),
  ]);

  const emol_roles = [...new Set(roleRows.map((r) => r.role))];
  const assigned_ships = [
    ...new Set(
      roleRows
        .filter(
          (r) =>
            ["DO", "FO"].includes(r.role) &&
            r.scope_type === "SHIP" &&
            r.scope_value,
        )
        .map((r) => r.scope_value),
    ),
  ];
  const assigned_commands = [
    ...new Set(
      roleRows
        .filter(
          (r) =>
            r.role === "CPO" && r.scope_type === "COMMAND" && r.scope_value,
        )
        .map((r) => r.scope_value),
    ),
  ];

  return {
    can_payroll: payrollRows.length > 0,
    can_emolument: emolRows.length > 0,
    can_view_payslip: true,
    can_access_email: true,
    emol_roles,
    assigned_ships,
    assigned_commands,
  };
}

module.exports = router;
module.exports.resolveCapabilities = resolveCapabilities;
