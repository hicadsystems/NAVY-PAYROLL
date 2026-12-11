"use strict";

/**
 * FILE: routes/user-dashboard/emolument/system/system.repository.js
 *
 * All SQL for ef_control CRUD.
 * This is now the single source of truth for emolument open/close state.
 *
 * Table columns (after migration):
 *   Id, processingyear, ship, formtype, startdate, enddate,
 *   status, audience, notes, createdby, datecreated, updatedby, updatedat
 */

const pool = require("../../../../config/db");
const config = require("../../../../config");

const { controlFormtypes } = require("./cycle-rules");

const DB = () => process.env.DB_OFFICERS || config.databases.officers;

// ─────────────────────────────────────────────────────────────
// SCHEMA — ef_control.audience
// The migration adds the column; this covers deployments where the
// migration has not been run yet (same approach as ef_settings).
// ─────────────────────────────────────────────────────────────

let audienceColumnReady = false;

async function ensureAudienceColumn() {
  if (audienceColumnReady) return;
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'ef_control'
       AND COLUMN_NAME = 'audience'`,
  );
  if (!Number(rows[0]?.n)) {
    await pool.query(
      `ALTER TABLE ef_control
         ADD COLUMN audience VARCHAR(16) NOT NULL DEFAULT 'ALL'`,
    );
  }
  audienceColumnReady = true;
}

// ─────────────────────────────────────────────────────────────
// READ
// ─────────────────────────────────────────────────────────────

/**
 * Return every ef_control row ordered by processingyear DESC, Id ASC.
 */
async function getAllControlRows() {
  await ensureAudienceColumn();
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT
       Id, processingyear, ship, formtype,
       startdate, enddate, status, audience, notes,
       createdby, datecreated, updatedby, updatedat
     FROM ef_control
     ORDER BY processingyear DESC, Id ASC`,
  );
  return rows;
}

/**
 * Return a single ef_control row by primary key.
 */
async function getControlRowById(id) {
  await ensureAudienceColumn();
  pool.useDatabase(DB());
  const [rows] = await pool.query(
    `SELECT
       Id, processingyear, ship, formtype,
       startdate, enddate, status, audience, notes,
       createdby, datecreated, updatedby, updatedat
     FROM ef_control
     WHERE Id = ? LIMIT 1`,
    [id],
  );
  return rows[0] || null;
}

/**
 * Resolve the effective open/close state for a given ship + formtype.
 *
 * Only windows that apply to this ship and form type are considered:
 * ship = <ship> or 'All', formtype = <type> or 'ALL'. (Before, any window
 * in date range could win when none matched — one ship's window opened the
 * form for every ship.)
 *
 * Priority:
 *   1. Exact ship + formtype match
 *   2. Exact ship + formtype = 'ALL'
 *   3. ship = 'All' + formtype match
 *   4. ship = 'All' + formtype = 'ALL'   ← global fallback
 *   Same priority → the newest row wins (latest decision: a Close added
 *   after an Open closes; a Reopen added after a Close reopens).
 *
 * formtype: 'OFFICER' | 'RATING' | 'TRAINING' (or the plural spellings);
 * 'ALL' applies no form-type filter.
 *
 * Returns the winning row or null if no row applies.
 */
async function resolveEffectiveStatus(shipName, formtype) {
  await ensureAudienceColumn();
  pool.useDatabase(DB());

  const ship = String(shipName || "All").trim() || "All";
  const types = controlFormtypes(formtype); // null → no filter
  const isGlobalShip = "(ship IS NULL OR TRIM(ship) IN ('', 'All'))";
  const isAllType = "(formtype IS NULL OR formtype IN ('', 'ALL'))";

  const t = types || [];
  const ph = t.map(() => "?").join(",");
  const typeFilter = types
    ? `AND (formtype IN (${ph}) OR ${isAllType})`
    : "";
  const typeMatch = types ? `formtype IN (${ph})` : "0";

  // Placeholders in SQL order: WHERE ship, WHERE types,
  // ORDER BY line 1 (ship, types), line 2 (ship), line 3 (types).
  const params = [ship, ...t, ship, ...t, ship, ...t];

  const [rows] = await pool.query(
    `SELECT Id, ship, formtype, status, audience, startdate, enddate, processingyear
     FROM ef_control
     WHERE NOW() BETWEEN startdate AND enddate
       AND (TRIM(ship) = ? OR ${isGlobalShip})
       ${typeFilter}
     ORDER BY
       (TRIM(ship) = ? AND ${typeMatch})  DESC,
       (TRIM(ship) = ? AND ${isAllType})  DESC,
       (${isGlobalShip} AND ${typeMatch}) DESC,
       (${isGlobalShip} AND ${isAllType}) DESC,
       Id DESC
     LIMIT 1`,
    params,
  );
  return rows[0] || null;
}

// ─────────────────────────────────────────────────────────────
// CREATE
// ─────────────────────────────────────────────────────────────

/**
 * Insert a new ef_control row.
 * Returns the newly created Id.
 */
async function createControlRow({
  processingyear,
  ship,
  formtype,
  startdate,
  enddate,
  status,
  audience,
  notes,
  createdby,
}) {
  await ensureAudienceColumn();
  pool.useDatabase(DB());
  const [result] = await pool.query(
    `INSERT INTO ef_control
       (processingyear, ship, formtype, startdate, enddate, status, audience, notes, createdby, datecreated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      String(processingyear),
      ship || "All",
      formtype || "ALL",
      startdate,
      enddate,
      status || "Open",
      audience || "ALL",
      notes || null,
      createdby,
    ],
  );
  return result.insertId;
}

// ─────────────────────────────────────────────────────────────
// UPDATE
// ─────────────────────────────────────────────────────────────

/**
 * Update an existing ef_control row by Id.
 * Returns true if a row was modified.
 */
async function updateControlRow(
  id,
  {
    processingyear,
    ship,
    formtype,
    startdate,
    enddate,
    status,
    audience,
    notes,
    updatedby,
  },
) {
  await ensureAudienceColumn();
  pool.useDatabase(DB());
  const [result] = await pool.query(
    `UPDATE ef_control
     SET processingyear = ?,
         ship           = ?,
         formtype       = ?,
         startdate      = ?,
         enddate        = ?,
         status         = ?,
         audience       = ?,
         notes          = ?,
         updatedby      = ?,
         updatedat      = NOW()
     WHERE Id = ?`,
    [
      String(processingyear),
      ship || "All",
      formtype || "ALL",
      startdate,
      enddate,
      status || "Open",
      audience || "ALL",
      notes || null,
      updatedby,
      id,
    ],
  );
  return result.affectedRows > 0;
}

// ─────────────────────────────────────────────────────────────
// DELETE
// ─────────────────────────────────────────────────────────────

/**
 * Hard-delete a control row by Id.
 * Returns true if a row was removed.
 */
async function deleteControlRow(id) {
  pool.useDatabase(DB());
  const [result] = await pool.query(`DELETE FROM ef_control WHERE Id = ?`, [
    id,
  ]);
  return result.affectedRows > 0;
}

// ─────────────────────────────────────────────────────────────
// AUDIT (re-uses the shared pattern from system.repository)
// ─────────────────────────────────────────────────────────────

async function insertAuditLog({
  tableName,
  action,
  recordKey,
  oldValues,
  newValues,
  performedBy,
  ipAddress,
}) {
  pool.useDatabase(DB());
  await pool.query(
    `INSERT INTO ef_audit_logs
       (table_name, action, record_key, old_values, new_values, performed_by, ip_address, performed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      tableName,
      action,
      recordKey,
      oldValues ? JSON.stringify(oldValues) : null,
      newValues ? JSON.stringify(newValues) : null,
      performedBy,
      ipAddress || null,
    ],
  );
}

// ─────────────────────────────────────────────────────────────
// SET ALL SHIPS OPEN STATUS
// Called when a Global (ship='All') ef_control row is created
// or updated. Syncs ef_ships.openship to match the control status.
//   open=1  → Open/Reopen  → personnel can access forms
//   open=0  → Close        → forms blocked at ship level
// ─────────────────────────────────────────────────────────────
async function setAllShipsOpenStatus(open) {
  pool.useDatabase(DB());
  await pool.query(`UPDATE ef_ships SET openship = ?`, [open ? 1 : 0]);
}

module.exports = {
  ensureAudienceColumn,
  getAllControlRows,
  getControlRowById,
  resolveEffectiveStatus,
  createControlRow,
  updateControlRow,
  deleteControlRow,
  setAllShipsOpenStatus,
  insertAuditLog,
};
