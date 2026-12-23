/**
 * Proof of identity for setting a password.
 *
 * A password can only be set with a one-time code (reset_code) that the server
 * hands out after the e-mailed OTP is confirmed. It is valid for 3 minutes and
 * for one use.
 *
 * The OTP and the reset_code share hr_employees.reset_hash, one at a time, each
 * hashed with its own prefix so that one can never be used as the other.
 * Exchanging an OTP replaces it, so it cannot be used twice.
 */

"use strict";

const crypto = require("crypto");
const { ipKeyGenerator } = require("express-rate-limit");
const pool = require("../config/db");

const CODE_MINUTES = 3;
const OTP_MINUTES = 30;
const MAX_OTP_ATTEMPTS = 3; // per code and network address
const MAX_OTP_TOTAL = 30; // per code, from everywhere together

// ── Input ───────────────────────────────────────────────────────────────────
// mysql2 turns an object given for a "?" into SQL (`column` = value), which can
// make a WHERE clause always true. Only plain text may reach a query.

/** Trimmed text, or "" for anything that is not text or a number. */
function text(value) {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * A service number in one spelling (upper case), or "". Plain ASCII only: the
 * database treats e.g. "N" and "Ñ" as equal, which would get round the
 * per-service-number limits.
 */
function serviceNumber(value) {
  const s = text(value).toUpperCase();
  return /^[\x20-\x7E]{1,50}$/.test(s) ? s : "";
}

// ── Hashes ──────────────────────────────────────────────────────────────────
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const otpHash = (userId, otp) => sha256(`otp:${serviceNumber(userId)}:${otp}`);
const codeHash = (userId, code) => sha256(`code:${serviceNumber(userId)}:${code}`);

const inMinutes = (n) => new Date(Date.now() + n * 60 * 1000);
const expired = (row) => !row.reset_expires_at || new Date(row.reset_expires_at) < new Date();

// ── One-time code ───────────────────────────────────────────────────────────
/**
 * Give out a reset_code. With `replacing`, only if that OTP is still
 * the pending one; returns null when another request got there first.
 */
async function issueCode(userId, replacing = null) {
  const code = crypto.randomBytes(32).toString("hex");
  const params = [codeHash(userId, code), inMinutes(CODE_MINUTES), userId];
  if (replacing) params.push(replacing);
  const [result] = await pool.query(
    `UPDATE hr_employees SET reset_hash = ?, reset_expires_at = ?
      WHERE Empl_ID = ?${replacing ? " AND reset_hash = ?" : ""}`,
    params,
  );
  if (!result.affectedRows) return null;
  return { reset_code: code, expires_in: CODE_MINUTES * 60 };
}

// ── OTP attempts ────────────────────────────────────────────────────────────
// Counted before the code is checked, so guesses sent at the same moment are
// all counted. In memory: a restart forgets the count, not a cancelled code.
//
// Three tries per address, not per service number: service numbers are printed
// on payslips, and a shared count let anyone cancel a member's reset. The total
// stops guessing spread over many addresses (30 tries at 1,000,000 codes).
const attempts = new Map(); // SERVICE NUMBER -> { total, at, byIp: Map(address -> count) }

/**
 * Use up one try.
 * @returns {{left: number, spent: boolean}} left: this address's tries after
 *   it, or -1 if there were none. spent: that was the last try for the code.
 */
function takeOtpAttempt(userId, ip) {
  const key = serviceNumber(userId);
  const from = ip ? ipKeyGenerator(ip) : "?";
  let rec = attempts.get(key);
  if (!rec || Date.now() - rec.at > OTP_MINUTES * 60 * 1000) {
    rec = { total: 0, at: Date.now(), byIp: new Map() };
    attempts.set(key, rec);
  }
  const used = rec.byIp.get(from) || 0;
  if (used >= MAX_OTP_ATTEMPTS || rec.total >= MAX_OTP_TOTAL) return { left: -1, spent: false };
  rec.byIp.set(from, used + 1);
  rec.total += 1;
  return { left: MAX_OTP_ATTEMPTS - used - 1, spent: rec.total >= MAX_OTP_TOTAL };
}

/** Start again (a new OTP was issued, or the right one was given). */
function clearOtpAttempts(userId) {
  attempts.delete(serviceNumber(userId));
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) {
    if (now - v.at > OTP_MINUTES * 60 * 1000) attempts.delete(k);
  }
}, 10 * 60 * 1000).unref();

function hasLeft(emp) {
  if (!emp) return false;
  if (emp.exittype && String(emp.exittype).trim() !== "") return true;
  const d = String(emp.DateLeft == null ? "" : emp.DateLeft).replace(/\D/g, "");
  if (d.length >= 8) {
    const t = new Date();
    const today = `${t.getFullYear()}${String(t.getMonth() + 1).padStart(2, "0")}${String(t.getDate()).padStart(2, "0")}`;
    return d.slice(0, 8) <= today;
  }
  return false;
}

module.exports = {
  OTP_MINUTES,
  hasLeft,
  text,
  serviceNumber,
  otpHash,
  codeHash,
  inMinutes,
  expired,
  issueCode,
  takeOtpAttempt,
  clearOtpAttempts,
};
