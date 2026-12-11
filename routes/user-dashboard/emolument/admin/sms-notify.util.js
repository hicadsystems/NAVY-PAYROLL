/**
 * FILE: routes/user-dashboard/emolument/admin/sms-notify.util.js
 *
 * Pure helpers for "SMS personnel yet to fill" — no database, no network,
 * so they can be unit-tested on their own (test/emolument/sms-notify.test.js).
 *
 *   normalizePhone      any Nigerian mobile as typed → "234XXXXXXXXXX"
 *   pickPhone           first usable of gsm_number / gsm_number2
 *   normalizeMessage    curly quotes, long dashes, odd spaces → plain text
 *   smsInfo             characters, SMS count per person, characters
 *                       Termii's plain SMS can't carry
 *   buildRecipientList  split personnel into "send" and "skipped" (with reason)
 *   messageHash         identity of a message, to spot repeat sends
 */

"use strict";

const crypto = require("crypto");

// ─────────────────────────────────────────────────────────────
// FILTERS
// ─────────────────────────────────────────────────────────────

const FORMTYPES = Object.freeze(["ALL", "OFFICERS", "RATINGS", "TRAINING"]);

/** Accepts the spellings used across ef_control and the UI. */
function normalizeFormtype(v) {
  const s = String(v || "ALL").trim().toUpperCase();
  if (s === "OFFICER" || s === "OFFICERS") return "OFFICERS";
  if (s === "RATING" || s === "RATINGS") return "RATINGS";
  if (s === "TRAINING" || s === "TRAINEE" || s === "TRAINEES")
    return "TRAINING";
  if (s === "ALL" || s === "") return "ALL";
  return null;
}

/** "" / "All" / null → null (every ship). */
function normalizeShip(v) {
  const s = String(v ?? "").trim();
  if (!s || s.toLowerCase() === "all") return null;
  return s;
}

// ─────────────────────────────────────────────────────────────
// PHONE NUMBERS
// ─────────────────────────────────────────────────────────────

// Nigerian mobile: 070x, 080x, 081x, 090x, 091x → 234 + 10 digits.
const NG_MOBILE_RE = /^234[789][01]\d{8}$/;

function toInternational(digits) {
  if (digits.startsWith("2340") && digits.length === 14)
    return "234" + digits.slice(4);
  if (digits.startsWith("234") && digits.length === 13) return digits;
  if (digits.startsWith("0") && digits.length === 11)
    return "234" + digits.slice(1);
  if (digits.length === 10 && /^[789]/.test(digits)) return "234" + digits;
  return null;
}

/**
 * @param {any} raw  e.g. "0803 123 4567", "+2348031234567",
 *                   "08030000101/ 07030000202" (first usable one wins)
 * @returns {{ ok: true, phone: string } | { ok: false, reason: "NO_NUMBER"|"BAD_NUMBER" }}
 */
function normalizePhone(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, reason: "NO_NUMBER" };

  // Several numbers in one cell: split on / , ; | or the word "or".
  const parts = text.split(/[\/,;|]|\bor\b/i);
  for (const part of parts) {
    const digits = part.replace(/\D/g, "");
    if (!digits) continue;
    const intl = toInternational(digits);
    if (intl && NG_MOBILE_RE.test(intl)) return { ok: true, phone: intl };
  }
  return { ok: false, reason: "BAD_NUMBER" };
}

/**
 * First usable number of a personnel's two GSM fields.
 * @returns {{ ok: boolean, phone?: string, raw: string, reason?: string }}
 */
function pickPhone(primary, secondary) {
  const a = normalizePhone(primary);
  if (a.ok) return { ok: true, phone: a.phone, raw: String(primary).trim() };
  const b = normalizePhone(secondary);
  if (b.ok) return { ok: true, phone: b.phone, raw: String(secondary).trim() };
  const raw = [primary, secondary]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" / ");
  // "No number" only when both fields are empty.
  return { ok: false, raw, reason: raw ? "BAD_NUMBER" : "NO_NUMBER" };
}

/** "2348031234567" → "08031234567" for display. */
function localFormat(phone) {
  const s = String(phone || "");
  return s.startsWith("234") && s.length === 13 ? "0" + s.slice(3) : s;
}

// ─────────────────────────────────────────────────────────────
// MESSAGE TEXT
// ─────────────────────────────────────────────────────────────

const MAX_SMS_PER_PERSON = 3;
const MAX_CHARS = MAX_SMS_PER_PERSON * 153; // 459

// GSM 03.38 basic set (1 unit each) and extension set (2 units each).
const GSM_BASIC = new Set(
  (
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?" +
    "¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
  ).split(""),
);
const GSM_EXTENDED = new Set("^{}\\[~]|€".split(""));

/** Swap characters phones often insert for their plain equivalents. */
function normalizeMessage(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[  -   　\t]/g, " ")
    .replace(/[​-‍﻿]/g, "")
    .replace(/[ ]+\n/g, "\n")
    .trim();
}

/**
 * @param {string} text  already normalised
 * @returns {{ chars: number, units: number, smsCount: number,
 *             badChars: string[], tooLong: boolean }}
 *   units    — GSM units (extension characters count twice)
 *   smsCount — SMS each person is charged for
 *   badChars — characters plain SMS cannot carry (must be removed)
 */
function smsInfo(text) {
  const chars = [...text];
  let units = 0;
  const bad = new Set();
  for (const ch of chars) {
    if (GSM_BASIC.has(ch)) units += 1;
    else if (GSM_EXTENDED.has(ch)) units += 2;
    else {
      bad.add(ch);
      units += 1;
    }
  }
  const smsCount = units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153);
  return {
    chars: chars.length,
    units,
    smsCount,
    badChars: [...bad],
    tooLong: smsCount > MAX_SMS_PER_PERSON,
  };
}

/** @returns {string|null} why the message can't be sent, or null. */
function validateMessage(text) {
  if (!text) return "Type the message first.";
  const info = smsInfo(text);
  if (info.badChars.length)
    return (
      `Remove these characters — plain SMS can't carry them: ` +
      info.badChars.map((c) => `"${c}"`).join(" ")
    );
  if (info.tooLong)
    return `The message is too long: keep it within ${MAX_SMS_PER_PERSON} SMS (${MAX_CHARS} characters).`;
  return null;
}

function messageHash(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

// ─────────────────────────────────────────────────────────────
// RECIPIENTS
// ─────────────────────────────────────────────────────────────

const SKIP_REASONS = Object.freeze({
  NO_NUMBER: "No phone number",
  BAD_NUMBER: "Phone number not valid",
  REPEATED: "Same number as another personnel on the list",
  ALREADY_SENT: "Already received this message",
});

function displayName(p) {
  return [p.Rank, p.Surname, p.OtherName]
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

/**
 * @param {Array<object>} rows  ef_personalinfos rows (serviceNumber, Rank,
 *                              Surname, OtherName, ship, payrollclass,
 *                              gsm_number, gsm_number2)
 * @param {{ alreadySent?: Set<string>, alreadySentPhones?: Set<string> }} [opts]
 *        alreadySent       — service numbers that got this exact message before
 *        alreadySentPhones — numbers ("234…") that got this exact message before
 * @returns {{ send: object[], skipped: object[] }}
 */
function buildRecipientList(
  rows,
  { alreadySent = new Set(), alreadySentPhones = new Set() } = {},
) {
  const send = [];
  const skipped = [];
  const phoneOwner = new Map(); // phone → service number that keeps it

  for (const p of rows) {
    const base = {
      serviceNumber: String(p.serviceNumber ?? "").trim(),
      name: displayName(p),
      ship: p.ship ?? null,
      payrollclass: p.payrollclass ?? null,
    };
    const pick = pickPhone(p.gsm_number, p.gsm_number2);

    if (!pick.ok) {
      skipped.push({ ...base, phoneRaw: pick.raw || null, phone: null, reason: pick.reason });
      continue;
    }
    const entry = { ...base, phoneRaw: pick.raw, phone: pick.phone };

    if (phoneOwner.has(pick.phone)) {
      skipped.push({
        ...entry,
        reason: "REPEATED",
        sameAs: phoneOwner.get(pick.phone),
      });
      continue;
    }
    // Claim the number even when skipping below, so a second personnel on
    // the same phone can't make it receive the message again.
    phoneOwner.set(pick.phone, base.serviceNumber);

    if (alreadySent.has(base.serviceNumber) || alreadySentPhones.has(pick.phone)) {
      skipped.push({ ...entry, reason: "ALREADY_SENT" });
      continue;
    }
    send.push(entry);
  }
  return { send, skipped };
}

/** Count skipped entries by reason code. */
function countByReason(skipped) {
  const out = { NO_NUMBER: 0, BAD_NUMBER: 0, REPEATED: 0, ALREADY_SENT: 0 };
  for (const s of skipped) out[s.reason] = (out[s.reason] || 0) + 1;
  return out;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

module.exports = {
  FORMTYPES,
  MAX_SMS_PER_PERSON,
  MAX_CHARS,
  SKIP_REASONS,
  normalizeFormtype,
  normalizeShip,
  normalizePhone,
  pickPhone,
  localFormat,
  normalizeMessage,
  smsInfo,
  validateMessage,
  messageHash,
  displayName,
  buildRecipientList,
  countByReason,
  chunk,
};
