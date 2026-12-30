/**
 * FILE: routes/user-dashboard/emolument/admin/hr-sync/hr-sync.repository.js
 *
 * Reads what hr-sync.rules.js needs to plan a sync. SELECT only.
 * Everything is in the master (officers) database.
 */

"use strict";

const pool = require("../../../../../config/db");
const config = require("../../../../../config");
const { buildNameOrServiceNumberClause } = require("../../emolument.search");
const { PERSON_FIELDS, buildLookup, buildNames } = require("./hr-sync.rules");

const DB = () => process.env.DB_OFFICERS || config.databases.officers;

async function q(sql, params = []) {
  pool.useDatabase(DB());
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function isReady() {
  const [r] = await q(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'ef_emolument_forms' AND COLUMN_NAME = 'hr_synced_at'`,
    [DB()],
  );
  return Number(r.n) === 1;
}

// Confirmed, this cycle's form, not yet copied to HR.
const PENDING = `
  FROM ef_personalinfos p
  JOIN ef_emolument_forms f
    ON f.service_no = p.serviceNumber
   AND f.form_year  = p.FormYear
   AND f.status     = 'CPO_CONFIRMED'
   AND f.hr_synced_at IS NULL
  WHERE p.emolumentform = 'Yes'
    AND p.Status IN ('Verified', 'Updated')
    AND p.payrollclass IN (?)`;

/** search: a service number, or names in any order; blank for everyone. */
function matching(search) {
  const words = String(search || "").split(/\s+/).filter(Boolean);
  const clauses = words.map((w) => buildNameOrServiceNumberClause(w));
  return {
    sql: clauses.map((c) => `AND ${c.sql}`).join(" "),
    params: clauses.flatMap((c) => c.params),
  };
}

async function countPending(classes, search = "") {
  const m = matching(search);
  const [r] = await q(`SELECT COUNT(*) AS total ${PENDING} ${m.sql}`, [classes, ...m.params]);
  return Number(r.total);
}

/** Dates are formatted here: the driver would shift them by the time zone. */
async function getPending(classes, limit, offset, search = "") {
  const m = matching(search);
  return q(
    `SELECT p.serviceNumber, p.Surname, p.OtherName, p.\`Rank\`, p.payrollclass,
            p.MaritalStatus, p.religion, p.gsm_number, p.email, p.home_address,
            p.StateofOrigin, p.LocalGovt, p.command, p.ship, p.specialisation,
            p.entry_mode, p.entitlement, p.Bankcode, p.BankACNumber,
            DATE_FORMAT(p.Birthdate,   '%Y%m%d') AS Birthdate,
            DATE_FORMAT(p.advanceDate, '%Y%m%d') AS advanceDate,
            f.id AS formId, f.form_year AS formYear,
            DATE_FORMAT(COALESCE(f.submitted_at, p.datecreated), '%Y%m%d%H%i') AS submitted
     ${PENDING} ${m.sql}
     ORDER BY p.serviceNumber
     LIMIT ? OFFSET ?`,
    [classes, ...m.params, limit, offset],
  );
}

function group(rows, field) {
  const m = new Map();
  for (const r of rows) {
    const k = String(r[field]).trim().toUpperCase();
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(r);
  }
  return m;
}

const HR_COLUMNS = PERSON_FIELDS.map((f) => `\`${f.to}\``).join(", ");

/** HR, history and family rows for some service numbers, grouped by person. */
async function loadPeople(ids, since) {
  if (!ids.length) return null;
  const when = (a, b) => `DATE_FORMAT(COALESCE(${a}, ${b}), '%Y%m%d%H%i') AS changed`;
  const [hr, history, nok, spouse, children, hrNok, hrSpouse, hrChildren, officers] = await Promise.all([
    q(`SELECT Empl_ID, ${HR_COLUMNS} FROM hr_employees WHERE Empl_ID IN (?)`, [ids]),
    q(`SELECT * FROM py_emplhistory WHERE Empl_ID IN (?) AND period >= ? ORDER BY period`, [ids, since || "0"]),
    q(`SELECT service_no, nok_order, full_name, relationship, phone1, phone2, email, address
       FROM ef_nok WHERE service_no IN (?)`, [ids]),
    q(`SELECT service_no, full_name, phone1, email FROM ef_spouse WHERE service_no IN (?)`, [ids]),
    q(`SELECT service_no, child_name FROM ef_children WHERE service_no IN (?) ORDER BY birth_order, id`, [ids]),
    q(`SELECT nok_id AS id, Empl_ID, CONCAT_WS(' ', FirstName, LastName) AS name, IsActive AS active,
              NextofkinType, RShipcode, MobileNumber, HomeNumber, EmailAddress, FullAddress,
              ${when("ModifiedDate", "CreatedDate")}
       FROM nextofkin WHERE Empl_ID IN (?) ORDER BY nok_id DESC`, [ids]),
    q(`SELECT spouse_id AS id, Empl_ID, spname AS name, spactive AS active, spphone, spemail,
              ${when("Modifydate", "datecreated")}
       FROM spouse WHERE Empl_ID IN (?) ORDER BY spouse_id DESC`, [ids]),
    q(`SELECT child_id AS id, Empl_ID, chname AS name, chactive AS active,
              ${when("datemodified", "datecreated")}
       FROM children WHERE Empl_ID IN (?) ORDER BY child_id`, [ids]),
    // Their e-mail receives password resets, so a form must not change it.
    q(`SELECT user_id FROM users WHERE user_id IN (?)
       UNION SELECT user_id FROM ef_user_roles WHERE is_active = 1 AND user_id IN (?)`, [ids, ids]),
  ]);
  return {
    hr: group(hr, "Empl_ID"),
    history: group(history, "Empl_ID"),
    nok: group(nok, "service_no"),
    spouse: group(spouse, "service_no"),
    children: group(children, "service_no"),
    hrNok: group(hrNok, "Empl_ID"),
    hrSpouse: group(hrSpouse, "Empl_ID"),
    hrChildren: group(hrChildren, "Empl_ID"),
    officers: group(officers, "user_id"),
  };
}

/** Column sizes as they are on this server, whether or not they were widened. */
async function loadLimits() {
  const rows = await q(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS n
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('hr_employees', 'nextofkin', 'spouse', 'children')
       AND DATA_TYPE IN ('char', 'varchar')`,
    [DB()],
  );
  const out = { hr_employees: {}, nextofkin: {}, spouse: {}, children: {} };
  for (const r of rows) out[String(r.t).toLowerCase()][r.c] = Number(r.n);
  return out;
}

async function loadLookups() {
  const [title, marital, religion, state, lga, command, unit, specialisation, entrymode, bank, relationship,
    efState, efLga, efCommand] = await Promise.all([
    q(`SELECT Titlecode AS code, Description AS name FROM py_title`),
    q(`SELECT MaritalCode AS code, MaritalStatus AS name FROM py_maritalstatus`),
    q(`SELECT ReligionCode AS code, ReligionName AS name FROM py_religion`),
    q(`SELECT Statecode AS code, Statename AS name FROM py_tblstates`),
    q(`SELECT Lgcode AS code, Lgname AS name, Statecode AS state FROM py_tbllga`),
    q(`SELECT navalcmd AS code, name AS name FROM py_navalcommand`),
    q(`SELECT unitcode AS code, unitdesc AS name FROM ac_costcentre`),
    q(`SELECT sp_desc AS code, sp_desc AS name FROM py_specialisationarea`),
    q(`SELECT entrymode AS code, entryname AS name FROM entrymode`),
    q(`SELECT DISTINCT bankcode AS code, bankcode AS name FROM py_bank`),
    q(`SELECT RShipcode AS code, Relationship AS name FROM py_relationship`),
    q(`SELECT StateId AS code, Name AS name FROM ef_states`),
    q(`SELECT Id AS code, lgaName AS name FROM ef_localgovts`),
    q(`SELECT code AS code, commandName AS name FROM ef_commands`),
  ]);
  const byState = group(lga, "state");
  const lgas = new Map([...byState].map(([k, rows]) => [k, buildLookup(rows, 20)]));
  const none = buildLookup([]);
  return {
    title: buildLookup(title, 30),
    marital: buildLookup(marital, 20),
    religion: buildLookup(religion, 30),
    state: buildLookup(state, 15),
    lga: (stateCode) => lgas.get(String(stateCode || "").toUpperCase()) || none,
    command: buildLookup(command, 50),
    unit: buildLookup(unit, 50),
    specialisation: buildLookup(specialisation, 50),
    entrymode: buildLookup(entrymode, 50),
    bank: buildLookup(bank),
    relationship: buildLookup(relationship, 35),
    efState: buildNames(efState),
    efLga: buildNames(efLga),
    efCommand: buildNames(efCommand),
  };
}

module.exports = { isReady, countPending, getPending, loadPeople, loadLimits, loadLookups };
