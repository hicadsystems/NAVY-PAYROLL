/**
 * FILE: routes/user-dashboard/emolument/admin/sms-notify.repository.js
 *
 * SQL for "SMS personnel yet to fill" (Emolument Admin → Control System).
 *
 *   ef_personalinfos   who has not filled (same rule as the dashboard's
 *                      "Yet To Fill" and Personnel Mgt's "Not Filled")
 *   ef_sms_batches     one row per send (or test send)
 *   ef_sms_recipients  one row per personnel in a send: PENDING → SENT /
 *                      FAILED, or SKIPPED with the reason
 */

"use strict";

const pool = require("../../../../config/db");
const config = require("../../../../config");

const DB = () => process.env.DB_OFFICERS || config.databases.officers;

// ─────────────────────────────────────────────────────────────
// SCHEMA
// The migration creates the tables; this covers deployments where it has
// not been run yet (same approach as ef_settings).
// ─────────────────────────────────────────────────────────────

let tablesReady = false;

async function ensureTables() {
  if (tablesReady) return;
  pool.useDatabase(DB());
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ef_sms_batches (
       id             INT          NOT NULL AUTO_INCREMENT,
       purpose        VARCHAR(32)  NOT NULL DEFAULT 'NOT_FILLED',
       is_test        TINYINT(1)   NOT NULL DEFAULT 0,
       formtype       VARCHAR(16)  NULL,
       ship           VARCHAR(100) NULL,
       message        TEXT         NOT NULL,
       message_hash   CHAR(64)     NOT NULL,
       sms_count      INT          NOT NULL DEFAULT 1,
       sender_id      VARCHAR(11)  NULL,
       channel        VARCHAR(16)  NULL,
       total_count    INT          NOT NULL DEFAULT 0,
       sent_count     INT          NOT NULL DEFAULT 0,
       failed_count   INT          NOT NULL DEFAULT 0,
       skipped_count  INT          NOT NULL DEFAULT 0,
       status         VARCHAR(16)  NOT NULL DEFAULT 'PENDING',
       last_error     TEXT         NULL,
       created_by     VARCHAR(50)  NULL,
       created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
       completed_at   DATETIME     NULL,
       PRIMARY KEY (id),
       KEY idx_sms_batch_hash (message_hash),
       KEY idx_sms_batch_created (created_at)
     )`,
  );
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ef_sms_recipients (
       id             INT          NOT NULL AUTO_INCREMENT,
       batch_id       INT          NOT NULL,
       service_no     VARCHAR(20)  NULL,
       full_name      VARCHAR(150) NULL,
       ship           VARCHAR(100) NULL,
       payrollclass   VARCHAR(5)   NULL,
       phone_raw      VARCHAR(60)  NULL,
       phone          VARCHAR(16)  NULL,
       status         VARCHAR(10)  NOT NULL DEFAULT 'PENDING',
       reason         VARCHAR(255) NULL,
       message_id     VARCHAR(64)  NULL,
       updated_at     DATETIME     NULL,
       PRIMARY KEY (id),
       KEY idx_sms_rcpt_batch_status (batch_id, status),
       KEY idx_sms_rcpt_service (service_no)
     )`,
  );
  tablesReady = true;
}

// ─────────────────────────────────────────────────────────────
// WHO HAS NOT FILLED
// ─────────────────────────────────────────────────────────────

/**
 * Personnel who have not filled the form, live from ef_personalinfos.
 * @param {{ formtype: "ALL"|"OFFICERS"|"RATINGS"|"TRAINING", ship: string|null }} f
 */
async function getNotFilledPersonnel({ formtype = "ALL", ship = null } = {}) {
  pool.useDatabase(DB());
  const conditions = [
    "(p.Status IS NULL OR p.Status = '')",
    "(p.emolumentform IS NULL OR p.emolumentform != 'Yes')",
  ];
  const params = [];

  // payrollclass → form type, as resolveFormType(): 1 officers,
  // 6 trainees, everything else ratings.
  if (formtype === "OFFICERS") conditions.push("p.payrollclass = '1'");
  else if (formtype === "TRAINING") conditions.push("p.payrollclass = '6'");
  else if (formtype === "RATINGS")
    conditions.push(
      "(p.payrollclass IS NULL OR p.payrollclass NOT IN ('1', '6'))",
    );

  if (ship) {
    conditions.push("TRIM(p.ship) = TRIM(?)");
    params.push(ship);
  }

  const [rows] = await pool.query(
    `SELECT p.serviceNumber, p.Rank, p.Surname, p.OtherName,
            p.payrollclass, p.ship, p.gsm_number, p.gsm_number2
     FROM ef_personalinfos p
     WHERE ${conditions.join(" AND ")}
     ORDER BY p.payrollclass ASC, p.Surname ASC, p.OtherName ASC, p.serviceNumber ASC`,
    params,
  );
  return rows;
}

// ─────────────────────────────────────────────────────────────
// REPEAT SENDS
// ─────────────────────────────────────────────────────────────

/**
 * Who was sent this exact message in a real (not test) send.
 * @returns {Promise<{ serviceNumbers: Set<string>, phones: Set<string> }>}
 */
async function getAlreadySent(messageHash) {
  await ensureTables();
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT DISTINCT r.service_no, r.phone
     FROM ef_sms_recipients r
     INNER JOIN ef_sms_batches b ON b.id = r.batch_id
     WHERE b.message_hash = ? AND b.is_test = 0
       AND r.status = 'SENT'`,
    [messageHash],
  );
  const serviceNumbers = new Set();
  const phones = new Set();
  for (const r of rows) {
    if (r.service_no) serviceNumbers.add(String(r.service_no));
    if (r.phone) phones.add(String(r.phone));
  }
  return { serviceNumbers, phones };
}

// ─────────────────────────────────────────────────────────────
// BATCHES
// ─────────────────────────────────────────────────────────────

async function createBatch(b) {
  await ensureTables();
  pool.useDatabase(DB());
  const [result] = await pool.query(
    `INSERT INTO ef_sms_batches
       (purpose, is_test, formtype, ship, message, message_hash, sms_count,
        sender_id, channel, total_count, skipped_count, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      b.purpose || "NOT_FILLED",
      b.isTest ? 1 : 0,
      b.formtype || null,
      b.ship || null,
      b.message,
      b.messageHash,
      b.smsCount || 1,
      b.senderId || null,
      b.channel || null,
      b.totalCount || 0,
      b.skippedCount || 0,
      b.status || "PENDING",
      b.createdBy || null,
    ],
  );
  return result.insertId;
}

/** Insert recipients in chunks. Each: { serviceNumber, name, ship, payrollclass, phoneRaw, phone, status, reason } */
async function insertRecipients(batchId, recipients) {
  if (!recipients.length) return;
  pool.useDatabase(DB());
  for (let i = 0; i < recipients.length; i += 500) {
    const part = recipients.slice(i, i + 500);
    const values = part.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())").join(",");
    const params = [];
    for (const r of part) {
      params.push(
        batchId,
        r.serviceNumber || null,
        r.name ? String(r.name).slice(0, 150) : null,
        r.ship || null,
        r.payrollclass != null ? String(r.payrollclass).slice(0, 5) : null,
        r.phoneRaw ? String(r.phoneRaw).slice(0, 60) : null,
        r.phone || null,
        r.status || "PENDING",
        r.reason ? String(r.reason).slice(0, 255) : null,
      );
    }
    await pool.query(
      `INSERT INTO ef_sms_recipients
         (batch_id, service_no, full_name, ship, payrollclass, phone_raw, phone,
          status, reason, updated_at)
       VALUES ${values}`,
      params,
    );
  }
}

async function getPendingRecipients(batchId, limit) {
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT id, service_no, phone
     FROM ef_sms_recipients
     WHERE batch_id = ? AND status = 'PENDING'
     ORDER BY id ASC
     LIMIT ?`,
    [batchId, limit],
  );
  return rows;
}

async function markRecipients(ids, { status, messageId = null, reason = null }) {
  if (!ids.length) return;
  pool.useDatabase(DB());
  const ph = ids.map(() => "?").join(",");
  await pool.query(
    `UPDATE ef_sms_recipients
     SET status = ?, message_id = ?, reason = ?, updated_at = NOW()
     WHERE id IN (${ph})`,
    [status, messageId, reason ? String(reason).slice(0, 255) : null, ...ids],
  );
}

/** Retry: FAILED → PENDING, except people who got this message elsewhere since. */
async function requeueFailed(batchId, messageHash) {
  pool.useDatabase(DB());
  await pool.query(
    `UPDATE ef_sms_recipients r
     SET r.status = 'SKIPPED', r.reason = 'Already received this message',
         r.updated_at = NOW()
     WHERE r.batch_id = ? AND r.status IN ('FAILED', 'PENDING')
       AND r.service_no IN (
         SELECT service_no FROM (
           SELECT DISTINCT r2.service_no
           FROM ef_sms_recipients r2
           INNER JOIN ef_sms_batches b2 ON b2.id = r2.batch_id
           WHERE b2.message_hash = ? AND b2.is_test = 0
             AND r2.status = 'SENT' AND r2.batch_id <> ?
             AND r2.service_no IS NOT NULL
         ) AS sent_elsewhere
       )`,
    [batchId, messageHash, batchId],
  );
  const [result] = await pool.query(
    `UPDATE ef_sms_recipients
     SET status = 'PENDING', reason = NULL, updated_at = NOW()
     WHERE batch_id = ? AND status = 'FAILED'`,
    [batchId],
  );
  return result.affectedRows;
}

/** Recount a batch from its recipients and set its status. */
async function refreshBatch(batchId, { status, lastError, completed } = {}) {
  pool.useDatabase(DB());
  const [[c]] = await pool.query(
    `SELECT
       SUM(status = 'SENT')    AS sent,
       SUM(status = 'FAILED')  AS failed,
       SUM(status = 'SKIPPED') AS skipped,
       SUM(status IN ('PENDING', 'SENT', 'FAILED')) AS total
     FROM ef_sms_recipients WHERE batch_id = ?`,
    [batchId],
  );
  const sets = [
    "sent_count = ?",
    "failed_count = ?",
    "skipped_count = ?",
    "total_count = ?",
  ];
  const params = [
    Number(c.sent) || 0,
    Number(c.failed) || 0,
    Number(c.skipped) || 0,
    Number(c.total) || 0,
  ];
  if (status) {
    sets.push("status = ?");
    params.push(status);
  }
  if (lastError !== undefined) {
    sets.push("last_error = ?");
    params.push(lastError);
  }
  if (completed === true) sets.push("completed_at = NOW()");
  if (completed === false) sets.push("completed_at = NULL");
  await pool.query(
    `UPDATE ef_sms_batches SET ${sets.join(", ")} WHERE id = ?`,
    [...params, batchId],
  );
}

/** Batches left at SENDING by a stopped server (not in this process). */
async function markInterrupted(exceptIds) {
  await ensureTables();
  pool.useDatabase(DB());
  const ids = [...exceptIds];
  const extra = ids.length ? `AND id NOT IN (${ids.map(() => "?").join(",")})` : "";
  await pool.query(
    `UPDATE ef_sms_batches
     SET status = 'STOPPED',
         last_error = COALESCE(last_error, 'Interrupted: the server stopped while sending. Use Retry to send the rest.')
     WHERE status = 'SENDING' ${extra}`,
    ids,
  );
}

const BATCH_COLUMNS = `id, purpose, is_test, formtype, ship, message, sms_count,
  sender_id, channel, total_count, sent_count, failed_count, skipped_count,
  status, last_error, created_by, created_at, completed_at`;

async function listBatches(limit = 50) {
  await ensureTables();
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT ${BATCH_COLUMNS},
            (SELECT COUNT(*) FROM ef_sms_recipients r
              WHERE r.batch_id = b.id AND r.status = 'PENDING') AS pending_count
     FROM ef_sms_batches b
     ORDER BY id DESC
     LIMIT ?`,
    [limit],
  );
  return rows;
}

async function getBatch(id) {
  await ensureTables();
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT ${BATCH_COLUMNS}, message_hash,
            (SELECT COUNT(*) FROM ef_sms_recipients r
              WHERE r.batch_id = b.id AND r.status = 'PENDING') AS pending_count
     FROM ef_sms_batches b WHERE id = ? LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

async function getBatchRecipients(batchId, status = null) {
  pool.useDatabase(DB());
  const where = status ? "AND status = ?" : "";
  const [rows] = await pool.query(
    `SELECT id, service_no, full_name, ship, payrollclass, phone_raw, phone,
            status, reason, message_id, updated_at
     FROM ef_sms_recipients
     WHERE batch_id = ? ${where}
     ORDER BY FIELD(status, 'FAILED', 'PENDING', 'SKIPPED', 'SENT'), id ASC`,
    status ? [batchId, status] : [batchId],
  );
  return rows;
}

// ─────────────────────────────────────────────────────────────
// AUDIT
// ─────────────────────────────────────────────────────────────

async function insertAuditLog({ action, recordKey, newValues, performedBy, ipAddress }) {
  pool.useDatabase(DB());
  await pool.query(
    `INSERT INTO ef_audit_logs
       (table_name, action, record_key, old_values, new_values, performed_by, ip_address, performed_at)
     VALUES ('ef_sms_batches', ?, ?, NULL, ?, ?, ?, NOW())`,
    [
      action,
      recordKey,
      newValues ? JSON.stringify(newValues) : null,
      performedBy,
      ipAddress || null,
    ],
  );
}

module.exports = {
  ensureTables,
  getNotFilledPersonnel,
  getAlreadySent,
  createBatch,
  insertRecipients,
  getPendingRecipients,
  markRecipients,
  requeueFailed,
  refreshBatch,
  markInterrupted,
  listBatches,
  getBatch,
  getBatchRecipients,
  insertAuditLog,
};
