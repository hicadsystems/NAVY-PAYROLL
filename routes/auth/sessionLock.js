/**
 * FILE: routes/auth/sessionLock.js — the dashboard's lock screen.
 *
 *   GET  /api/session/status   { locked, reason, idleMinutes }
 *   POST /api/session/lock     { reason: "idle" | "manual" }
 *   POST /api/session/unlock   { password } -> { unlocked: true, token? }
 *
 * While a token is locked every other request made with it is refused with
 * 423 (middware/authentication.js, lib/sessionLock.js). Unlocking needs the
 * user's own password (hr_employees.password, as at sign in), checked here,
 * with at most 5 wrong tries per 15 minutes. A token that has expired (the
 * 8 h login) can still be unlocked for a day after: the password renews it,
 * so the user carries on where they were instead of signing in again.
 */

"use strict";

const express = require("express");
const jwt = require("jsonwebtoken");
const router = express.Router();
const pool = require("../../config/db");
const config = require("../../config");
const sessionLock = require("../../lib/sessionLock");
const { detectFormat, verifyHashed } = require("../../utils/legacyPassword");

const SECRET = config.jwt.secret;
const OFFICERS_DB = () => process.env.DB_OFFICERS || config.databases.officers;
const TOKEN_LIFETIME = "8h";
// renew on unlock when the token has less than this left
const RENEW_BEFORE_MS = 30 * 60 * 1000;

function ended(res, message = "Your session has ended. Please sign in again.") {
  return res.status(401).json({ code: "SESSION_ENDED", message });
}

/**
 * The request's token with a valid signature, expired or not.
 * Returns null when there is none or it is not ours.
 */
function readToken(req) {
  const token = sessionLock.requestToken(req);
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, SECRET, { ignoreExpiration: true });
    const expMs = decoded.exp ? decoded.exp * 1000 : Infinity;
    return { token, decoded, expMs, expired: expMs <= Date.now() };
  } catch {
    return null;
  }
}

/** A normal class login is stored in users.token (see verifyToken). */
const isStoredLogin = (d) => !!d.current_class && d.current_class === d.created_in;

router.get("/status", (req, res) => {
  const t = readToken(req);
  if (!t) return ended(res);
  const entry = sessionLock.lockedEntry(t.token);
  res.json({
    locked: !!entry || t.expired,
    reason: entry ? entry.reason : t.expired ? "expired" : null,
    idleMinutes: sessionLock.IDLE_MINUTES,
  });
});

router.post("/lock", (req, res) => {
  const t = readToken(req);
  if (!t) return ended(res);
  const reason = req.body && req.body.reason === "idle" ? "idle" : "manual";
  const entry = sessionLock.lock(t.token, t.decoded, reason);
  res.json({ locked: true, reason: entry.reason });
});

router.post("/unlock", async (req, res) => {
  const t = readToken(req);
  if (!t) return ended(res);
  const { token, decoded } = t;
  const userId = String(decoded.user_id || "");
  if (!userId) return ended(res);
  if (t.expired && Date.now() - t.expMs > sessionLock.RENEW_WINDOW_MS) return ended(res);

  const wait = sessionLock.retryAfterMs(userId);
  if (wait > 0) {
    const minutes = Math.ceil(wait / 60000);
    res.set("Retry-After", String(Math.ceil(wait / 1000)));
    return res.status(429).json({
      code: "TOO_MANY_ATTEMPTS",
      message: `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or sign out.`,
    });
  }

  const password = String((req.body && req.body.password) || "");
  if (!password) {
    return res.status(422).json({ code: "PASSWORD_REQUIRED", message: "Enter your password" });
  }

  try {
    // Still the live login? Signing in elsewhere replaces users.token.
    if (isStoredLogin(decoded)) {
      pool.useDatabase(decoded.created_in);
      const [rows] = await pool.query("SELECT token FROM users WHERE user_id = ?", [userId]);
      if (!rows.length) return ended(res);
      if (rows[0].token && rows[0].token !== token) {
        return ended(res, "You signed in somewhere else, so this session has ended. Please sign in again.");
      }
    }

    pool.useDatabase(OFFICERS_DB());
    const [emp] = await pool.query(
      "SELECT password, exittype FROM hr_employees WHERE Empl_ID = ? LIMIT 1",
      [userId],
    );
    const row = emp[0];
    if (!row || (row.exittype && String(row.exittype).trim() !== "")) return ended(res);

    let ok = false;
    const format = row.password ? detectFormat(row.password) : "unknown";
    if (format !== "plaintext" && format !== "unknown") {
      try {
        ok = (await verifyHashed(password, row.password)).ok;
      } catch (err) {
        console.error(`[unlock] ${userId}: verify failed:`, err.message);
      }
    }
    if (!ok) {
      sessionLock.recordFail(userId);
      return res.status(422).json({ code: "WRONG_PASSWORD", message: "Wrong password" });
    }

    sessionLock.clearFails(userId);
    sessionLock.unlock(token);

    // Renew an expired (or nearly expired) token with the same contents.
    let renewed = null;
    if (t.expMs - Date.now() < RENEW_BEFORE_MS) {
      const { iat, exp, nbf, ...payload } = decoded;
      renewed = jwt.sign(payload, SECRET, { expiresIn: TOKEN_LIFETIME });
      if (isStoredLogin(decoded)) {
        pool.useDatabase(decoded.created_in);
        await pool.query("UPDATE users SET token = ? WHERE user_id = ?", [renewed, userId]);
      }
    }

    res.json({ unlocked: true, ...(renewed ? { token: renewed } : {}) });
  } catch (err) {
    console.error("❌ Unlock error:", err);
    res.status(500).json({ code: "SERVER_ERROR", message: "Could not unlock. Try again." });
  }
});

module.exports = router;
