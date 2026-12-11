/**
 * FILE: providers/sms.api.js
 *
 * Termii SMS provider — used by the emolument "SMS personnel yet to fill"
 * screen (Emolument Admin → Control System).
 *
 * Settings (config.js → termii):
 *   TERMII_API_KEY      same key the email OTP uses
 *   TERMII_BASE_URL     the account's own base URL (Termii dashboard)
 *   TERMII_SENDER_ID    approved sender ID, 3–11 characters
 *   TERMII_SMS_CHANNEL  "dnd" (default — reaches DND numbers) or "generic"
 *
 * Termii endpoints used:
 *   POST /api/sms/send        one number
 *   POST /api/sms/send/bulk   up to 100 numbers, same text
 *   GET  /api/get-balance     account balance
 *
 * Numbers go to Termii in international format without "+": 2348031234567.
 * The API key is never logged.
 */

"use strict";

const cfg = require("../config");

const BULK_LIMIT = 100; // Termii's maximum numbers per bulk request
const TIMEOUT_MS = 30000;

class TermiiSmsError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, body?: any, retryable?: boolean }} [info]
   */
  constructor(
    message,
    { status = 0, body = null, retryable = false, ambiguous = false } = {},
  ) {
    super(message);
    this.name = "TermiiSmsError";
    this.status = status;
    this.body = body;
    // retryable: Termii did not take it (network down, 5xx, 429) — safe to resend
    this.retryable = retryable;
    // ambiguous: no answer in time — Termii may have sent it; don't resend blindly
    this.ambiguous = ambiguous;
  }
}

class TermiiSmsProvider {
  get apiKey() {
    return cfg.termii.api_key;
  }
  get baseUrl() {
    return String(cfg.termii.base_url || "https://v4.api.termii.com").replace(
      /\/+$/,
      "",
    );
  }
  get senderId() {
    return cfg.termii.sender_id ? String(cfg.termii.sender_id).trim() : "";
  }
  get channel() {
    const c = String(cfg.termii.sms_channel || "dnd").trim().toLowerCase();
    return c === "generic" ? "generic" : "dnd";
  }

  /** What is missing before SMS can be sent. */
  configStatus() {
    const missing = [];
    if (!this.apiKey) missing.push("TERMII_API_KEY");
    if (!this.senderId) missing.push("TERMII_SENDER_ID");
    else if (this.senderId.length < 3 || this.senderId.length > 11)
      missing.push("TERMII_SENDER_ID (must be 3–11 characters)");
    return {
      ready: missing.length === 0,
      missing,
      senderId: this.senderId || null,
      channel: this.channel,
      host: this.baseUrl.replace(/^https?:\/\//, ""),
    };
  }

  async _request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === "AbortError") {
        // Timed out: Termii may already have sent it.
        throw new TermiiSmsError(
          "Termii did not answer within 30 seconds; these may or may not have been sent.",
          { ambiguous: true },
        );
      }
      throw new TermiiSmsError(`Could not reach Termii: ${err.message}`, {
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text.slice(0, 300) };
    }

    if (!res.ok) {
      const msg =
        (data && (data.message || data.error)) || `HTTP ${res.status}`;
      throw new TermiiSmsError(`Termii refused the request: ${msg}`, {
        status: res.status,
        body: data,
        retryable: res.status === 429 || res.status >= 500,
      });
    }
    return data || {};
  }

  _sendBody(to, sms) {
    if (!this.apiKey) throw new TermiiSmsError("TERMII_API_KEY is not set.");
    if (!this.senderId)
      throw new TermiiSmsError("TERMII_SENDER_ID is not set.");
    return {
      api_key: this.apiKey,
      to,
      from: this.senderId,
      sms,
      // Only "plain" is documented. Messages are checked to be plain
      // GSM text before they get here (sms-notify.util.js).
      type: "plain",
      channel: this.channel,
    };
  }

  /**
   * Send one SMS.
   * @param {{ to: string, sms: string }} msg
   * @returns {Promise<{ messageId: string|null, balance: any, raw: object }>}
   */
  async sendOne({ to, sms }) {
    const data = await this._request(
      "POST",
      "/api/sms/send",
      this._sendBody(to, sms),
    );
    return {
      messageId: data.message_id_str || data.message_id || null,
      balance: data.balance ?? null,
      raw: data,
    };
  }

  /**
   * Send the same SMS to up to 100 numbers.
   * @param {{ to: string[], sms: string }} msg
   * @returns {Promise<{ messageId: string|null, balance: any, raw: object }>}
   */
  async sendBulk({ to, sms }) {
    if (!Array.isArray(to) || to.length === 0)
      throw new TermiiSmsError("No numbers to send to.");
    if (to.length > BULK_LIMIT)
      throw new TermiiSmsError(
        `Termii accepts at most ${BULK_LIMIT} numbers per bulk request.`,
      );
    const data = await this._request(
      "POST",
      "/api/sms/send/bulk",
      this._sendBody(to, sms),
    );
    return {
      messageId: data.message_id_str || data.message_id || null,
      balance: data.balance ?? null,
      raw: data,
    };
  }

  /** @returns {Promise<{ balance: any, currency: string|null }>} */
  async getBalance() {
    if (!this.apiKey) throw new TermiiSmsError("TERMII_API_KEY is not set.");
    const data = await this._request(
      "GET",
      `/api/get-balance?api_key=${encodeURIComponent(this.apiKey)}`,
    );
    return { balance: data.balance ?? null, currency: data.currency || null };
  }
}

module.exports = new TermiiSmsProvider();
module.exports.TermiiSmsError = TermiiSmsError;
module.exports.BULK_LIMIT = BULK_LIMIT;
