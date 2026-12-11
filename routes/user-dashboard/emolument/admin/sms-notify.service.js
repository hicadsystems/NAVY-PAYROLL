/**
 * FILE: routes/user-dashboard/emolument/admin/sms-notify.service.js
 *
 * "SMS personnel yet to fill" — Emolument Admin → Control System.
 *
 *   getStatus    Termii settings check (the account balance is not read)
 *   preview      who would get the SMS, who is skipped and why
 *   sendTest     one SMS to a number the admin types (logged as a test)
 *   startSend    log a batch, then send in the background, 100 numbers per
 *                Termii request; the screen polls getBatch for progress
 *   retryBatch   send again to the failed / unsent ones of a batch
 *   listBatches / getBatch   history
 *
 * The list is read live from the database when you press Send, with the
 * same "not filled" rule as the reopening, so the people who get the SMS
 * are the people the reopening lets in.
 */

"use strict";

const crypto = require("crypto");
const pool = require("../../../../config/db");
const sms = require("../../../../providers/sms.api");
const repo = require("./sms-notify.repository");
const util = require("./sms-notify.util");

const PAUSE_BETWEEN_REQUESTS_MS = 400;
const MAX_ATTEMPTS = 3; // per 100-number request, for network / 5xx / 429
const MAX_FAILED_GROUPS_IN_A_ROW = 3; // then stop: Termii is down

// Batches being sent by this server process right now.
const running = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(code, message) {
  return { success: false, code, message };
}

// Background work must not share the admin's request DB context: config/db.js
// keys the current database by session (user id), so another request by the
// same admin could switch it mid-send. Same isolation as the scheduler.
function runDetached(label, fn) {
  const ctx = pool._getSessionContext ? pool._getSessionContext() : null;
  const sessionId = `sms-notify:${crypto.randomUUID()}`;
  const wrapped = async () => {
    try {
      await fn();
    } catch (err) {
      console.error(`❌ ${label}:`, err);
    } finally {
      try {
        pool.clearSession(sessionId);
      } catch {
        /* ignore */
      }
    }
  };
  setImmediate(() => (ctx ? ctx.run(sessionId, wrapped) : wrapped()));
}

function readFilters(body = {}) {
  const formtype = util.normalizeFormtype(body.formtype);
  if (!formtype) return { error: "Choose Officers, Ratings, Trainees or All." };
  return { formtype, ship: util.normalizeShip(body.ship) };
}

function readMessage(text) {
  const message = util.normalizeMessage(text);
  const info = util.smsInfo(message);
  return { message, info, error: util.validateMessage(message) };
}

async function buildList({ formtype, ship }, message, skipAlreadySent) {
  const rows = await repo.getNotFilledPersonnel({ formtype, ship });
  const sent =
    skipAlreadySent && message
      ? await repo.getAlreadySent(util.messageHash(message))
      : { serviceNumbers: new Set(), phones: new Set() };
  const list = util.buildRecipientList(rows, {
    alreadySent: sent.serviceNumbers,
    alreadySentPhones: sent.phones,
  });
  return { notFilled: rows.length, ...list };
}

// ─────────────────────────────────────────────────────────────
// STATUS
// ─────────────────────────────────────────────────────────────

async function getStatus() {
  const cfg = sms.configStatus();
  return { success: true, data: { ...cfg, sending: [...running] } };
}

// ─────────────────────────────────────────────────────────────
// AUDIT
// ef_audit_logs.action is an ENUM (INSERT, UPDATE, DELETE, RESPONDED,
// CLOSED), so the SMS event goes in new_values.event. A failed audit write
// is logged and never stops or misreports a send: by then the SMS may
// already be out.
// ─────────────────────────────────────────────────────────────

async function audit({ event, action, recordKey, newValues, performedBy, ip }) {
  try {
    await repo.insertAuditLog({
      action,
      recordKey,
      newValues: { event, ...newValues },
      performedBy,
      ipAddress: ip,
    });
  } catch (err) {
    console.error(`⚠️  SMS audit log (${event}, batch ${recordKey}) not written:`, err.message);
  }
}

// ─────────────────────────────────────────────────────────────
// PREVIEW
// ─────────────────────────────────────────────────────────────

async function preview(body) {
  const f = readFilters(body);
  if (f.error) return fail(400, f.error);
  const { message, info } = readMessage(body.message);
  const skipAlreadySent = body.skipAlreadySent !== false;

  const list = await buildList(f, message, skipAlreadySent);

  return {
    success: true,
    data: {
      filters: f,
      notFilled: list.notFilled,
      toSend: list.send.length,
      skippedCount: list.skipped.length,
      skippedByReason: util.countByReason(list.skipped),
      skipped: list.skipped.map((s) => ({
        serviceNumber: s.serviceNumber,
        name: s.name,
        ship: s.ship,
        phone: s.phoneRaw,
        reason: util.SKIP_REASONS[s.reason] || s.reason,
        sameAs: s.sameAs || null,
      })),
      message,
      sms: info,
      smsUnits: list.send.length * (info.smsCount || 1),
    },
  };
}

// ─────────────────────────────────────────────────────────────
// TEST SEND
// ─────────────────────────────────────────────────────────────

async function sendTest(body, performedBy, ip) {
  const cfg = sms.configStatus();
  if (!cfg.ready)
    return fail(400, `SMS is not set up on the server: ${cfg.missing.join(", ")} missing.`);

  const phone = util.normalizePhone(body.phone);
  if (!phone.ok) return fail(400, "Type a valid Nigerian mobile number, e.g. 08031234567.");

  const { message, info, error } = readMessage(body.message);
  if (error) return fail(400, error);

  const batchId = await repo.createBatch({
    isTest: true,
    message,
    messageHash: util.messageHash(message),
    smsCount: info.smsCount,
    senderId: cfg.senderId,
    channel: cfg.channel,
    totalCount: 1,
    status: "SENDING",
    createdBy: performedBy,
  });
  await repo.insertRecipients(batchId, [
    { name: "Test", phoneRaw: String(body.phone).trim(), phone: phone.phone },
  ]);
  const [rcpt] = await repo.getPendingRecipients(batchId, 1);

  let res;
  try {
    res = await sms.sendOne({ to: phone.phone, sms: message });
  } catch (err) {
    await repo.markRecipients([rcpt.id], { status: "FAILED", reason: err.message });
    await repo.refreshBatch(batchId, {
      status: "FAILED",
      lastError: err.message,
      completed: true,
    });
    return fail(502, err.message);
  }

  // Termii has accepted it: from here nothing may turn this into a failure.
  try {
    await repo.markRecipients([rcpt.id], { status: "SENT", messageId: res.messageId });
    await repo.refreshBatch(batchId, { status: "DONE", completed: true });
  } catch (err) {
    console.error(`⚠️  SMS test batch ${batchId}: sent, but not recorded:`, err.message);
  }
  await audit({
    event: "SMS_TEST",
    action: "INSERT",
    recordKey: String(batchId),
    newValues: { to: util.localFormat(phone.phone), smsCount: info.smsCount },
    performedBy,
    ip,
  });
  return {
    success: true,
    message: `Test SMS sent to ${util.localFormat(phone.phone)}.`,
    data: { batchId, messageId: res.messageId },
  };
}

// ─────────────────────────────────────────────────────────────
// SEND
// ─────────────────────────────────────────────────────────────

async function startSend(body, performedBy, ip) {
  if (running.size)
    return fail(409, "Another SMS send is still running. Wait for it to finish.");

  const cfg = sms.configStatus();
  if (!cfg.ready)
    return fail(400, `SMS is not set up on the server: ${cfg.missing.join(", ")} missing.`);

  const f = readFilters(body);
  if (f.error) return fail(400, f.error);
  const { message, info, error } = readMessage(body.message);
  if (error) return fail(400, error);
  const skipAlreadySent = body.skipAlreadySent !== false;

  const list = await buildList(f, message, skipAlreadySent);
  if (!list.send.length)
    return fail(400, "Nobody on this list can be sent the SMS (no usable numbers, or all have received it).");

  // Batches a stopped server left at SENDING can be retried from History.
  await repo.markInterrupted(running);

  const batchId = await repo.createBatch({
    formtype: f.formtype,
    ship: f.ship,
    message,
    messageHash: util.messageHash(message),
    smsCount: info.smsCount,
    senderId: cfg.senderId,
    channel: cfg.channel,
    totalCount: list.send.length,
    skippedCount: list.skipped.length,
    status: "SENDING",
    createdBy: performedBy,
  });
  running.add(batchId);

  try {
    await repo.insertRecipients(batchId, [
      ...list.send.map((r) => ({ ...r, status: "PENDING" })),
      ...list.skipped.map((r) => ({
        ...r,
        status: "SKIPPED",
        reason:
          r.reason === "REPEATED"
            ? `Same number as ${r.sameAs}`
            : util.SKIP_REASONS[r.reason] || r.reason,
      })),
    ]);
  } catch (err) {
    running.delete(batchId);
    await repo.refreshBatch(batchId, { status: "FAILED", lastError: err.message, completed: true });
    throw err;
  }

  await audit({
    event: "SMS_SEND",
    action: "INSERT",
    recordKey: String(batchId),
    newValues: {
      formtype: f.formtype,
      ship: f.ship,
      toSend: list.send.length,
      skipped: list.skipped.length,
      smsCount: info.smsCount,
      senderId: cfg.senderId,
      channel: cfg.channel,
    },
    performedBy,
    ip,
  });

  runDetached(`SMS batch ${batchId}`, () => processBatch(batchId, message));

  return {
    success: true,
    message: `Sending to ${list.send.length} personnel.`,
    data: { batchId, toSend: list.send.length, skipped: list.skipped.length },
  };
}

/**
 * Send every PENDING recipient of a batch, 100 numbers per Termii request.
 *   network error, 5xx, 429 → wait and try that group again (3 tries), then
 *                              mark it FAILED and go on; 3 groups failing in
 *                              a row stops the send
 *   no answer in 30 s        → mark that group FAILED (Termii may have sent
 *                              it, so it is not resent automatically)
 *   any other refusal        → stop (bad key, sender ID, no balance); the
 *                              rest stay PENDING for Retry once it's fixed
 */
async function processBatch(batchId, message) {
  running.add(batchId);
  let stopError = null;
  let failedInARow = 0;
  try {
    await repo.refreshBatch(batchId, { status: "SENDING", lastError: null, completed: false });

    for (;;) {
      const pending = await repo.getPendingRecipients(batchId, sms.BULK_LIMIT);
      if (!pending.length) break;
      const ids = pending.map((r) => r.id);
      const to = pending.map((r) => r.phone);

      let sent = false;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS && !sent; attempt++) {
        try {
          const res = await sms.sendBulk({ to, sms: message });
          await repo.markRecipients(ids, { status: "SENT", messageId: res.messageId });
          sent = true;
        } catch (err) {
          const lastTry = attempt === MAX_ATTEMPTS;
          if (err.retryable && !lastTry) {
            await sleep(err.status === 429 ? 5000 * attempt : 2000 * attempt);
            continue;
          }
          if (err.retryable || err.ambiguous) {
            await repo.markRecipients(ids, { status: "FAILED", reason: err.message });
            failedInARow++;
            if (failedInARow >= MAX_FAILED_GROUPS_IN_A_ROW)
              stopError = `Stopped after repeated failures: ${err.message}`;
          } else {
            stopError = err.message; // Termii refused: stop, leave the rest PENDING
          }
          break;
        }
      }
      if (sent) failedInARow = 0;
      if (stopError) break;
      await repo.refreshBatch(batchId);
      await sleep(PAUSE_BETWEEN_REQUESTS_MS);
    }
  } catch (err) {
    stopError = `Send stopped: ${err.message}`;
  } finally {
    running.delete(batchId);
    await repo.refreshBatch(batchId, {
      status: stopError ? "STOPPED" : "DONE",
      lastError: stopError,
      completed: true,
    });
  }
}

async function retryBatch(batchId, performedBy, ip) {
  if (running.size)
    return fail(409, "Another SMS send is still running. Wait for it to finish.");
  const cfg = sms.configStatus();
  if (!cfg.ready)
    return fail(400, `SMS is not set up on the server: ${cfg.missing.join(", ")} missing.`);

  const batch = await repo.getBatch(batchId);
  if (!batch) return fail(404, "Send not found.");
  if (batch.is_test) return fail(400, "Test sends can't be retried; send a new test.");

  await repo.markInterrupted(running);
  const requeued = await repo.requeueFailed(batchId, batch.message_hash);
  const refreshed = await repo.getBatch(batchId);
  const pending = Number(refreshed.pending_count) || 0;
  if (!pending) return fail(400, "Nothing left to send in this batch.");

  await audit({
    event: "SMS_RETRY",
    action: "UPDATE",
    recordKey: String(batchId),
    newValues: { requeued, pending },
    performedBy,
    ip,
  });

  running.add(batchId);
  runDetached(`SMS batch ${batchId} retry`, () => processBatch(batchId, batch.message));
  return {
    success: true,
    message: `Sending to the ${pending} remaining personnel.`,
    data: { batchId, pending },
  };
}

// ─────────────────────────────────────────────────────────────
// HISTORY
// ─────────────────────────────────────────────────────────────

function withRunning(b) {
  if (!b) return b;
  const { message_hash, ...rest } = b;
  return { ...rest, running: running.has(b.id) };
}

async function listBatches() {
  await repo.markInterrupted(running);
  const rows = await repo.listBatches(50);
  return { success: true, data: rows.map(withRunning) };
}

async function getBatch(batchId, status, { summary = false } = {}) {
  const batch = await repo.getBatch(batchId);
  if (!batch) return fail(404, "Send not found.");
  if (summary) return { success: true, data: { batch: withRunning(batch) } };
  const valid = ["SENT", "FAILED", "SKIPPED", "PENDING"];
  const recipients = await repo.getBatchRecipients(
    batchId,
    valid.includes(status) ? status : null,
  );
  return {
    success: true,
    data: {
      batch: withRunning(batch),
      recipients: recipients.map((r) => ({
        ...r,
        phone: r.phone ? util.localFormat(r.phone) : null,
      })),
    },
  };
}

module.exports = {
  getStatus,
  preview,
  sendTest,
  startSend,
  retryBatch,
  listBatches,
  getBatch,
};
