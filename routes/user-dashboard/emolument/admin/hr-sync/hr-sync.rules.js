/**
 * FILE: routes/user-dashboard/emolument/admin/hr-sync/hr-sync.rules.js
 *
 * What a confirmed emolument form changes in the HR tables.
 * Pure functions, no database. Tested in test/emolument/hr-sync.test.js.
 *
 *   ef_personalinfos → hr_employees
 *   ef_nok           → nextofkin
 *   ef_spouse        → spouse
 *   ef_children      → children
 *
 * THE LATEST CHANGE WINS, field by field:
 *   HR record not edited since the form was submitted    → form
 *   edited since, but this field is unchanged            → form
 *   edited since, and this field changed                 → payroll
 *   edited since, and py_emplhistory cannot say          → payroll (flagged)
 * py_emplhistory holds one snapshot per person per month, taken before the
 * month's first edit; its period moves to the month's last edit. The first
 * snapshot dated after submission therefore shows the record before the edits.
 *
 * A blank form value never changes HR. A value that has no payroll code, or is
 * too long for its column, is skipped and reported, never cut.
 *
 * NEVER SYNCED, because payroll calculates pay from them: DateEmpl (free pay),
 * datepmted / seniorityDate (salary step), grade, class, loans, allowances.
 */

"use strict";

const OUTCOME = Object.freeze({
  UPDATE: "update", // HR takes the form's value
  PAYROLL_WINS: "payroll_wins", // HR changed it after submission
  UNKNOWN: "unknown", // HR edited later, cannot tell if this field changed
  UNMATCHED: "unmatched", // no payroll code for the form's value
  TOO_LONG: "too_long", // does not fit the HR column
  PROTECTED: "protected", // sign-in e-mail of an administrator or officer
  SIMILAR: "similar", // probably a child HR already has, spelt differently
});

const text = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const key = (v) => text(v).toUpperCase().replace(/[^A-Z0-9]/g, "");

// ── Lookups ────────────────────────────────────────────────

/**
 * Finds a payroll code from a code or a name.
 * @param {{code, name}[]} rows
 * @param {number} [nameMax]  size of the payroll name column; a stored name
 *   that fills it may have been cut, so a longer form name can match it.
 */
function buildLookup(rows, nameMax = 0) {
  const byCode = new Map();
  const byName = new Map();
  const cut = [];
  for (const r of rows || []) {
    const code = text(r.code);
    if (!code) continue;
    byCode.set(code.toUpperCase(), code);
    const n = key(r.name);
    if (!n) continue;
    if (!byName.has(n)) byName.set(n, new Set());
    byName.get(n).add(code);
    if (nameMax && String(r.name).trim().length >= nameMax) cut.push([n, code]);
  }
  const only = (codes) => (codes.size === 1 ? [...codes][0] : null);
  return {
    /** The payroll code, or null when there is none or more than one. */
    code(value) {
      const v = text(value);
      if (!v) return null;
      const n = key(v);
      if (byName.has(n)) return only(byName.get(n));
      if (byCode.has(v.toUpperCase())) return byCode.get(v.toUpperCase());
      return only(new Set(cut.filter(([c]) => n.startsWith(c)).map(([, c]) => c)));
    },
  };
}

/** Form ids → names (ef_states, ef_commands …). An unknown id is kept as it is. */
function buildNames(rows) {
  const m = new Map((rows || []).map((r) => [text(r.code).toUpperCase(), text(r.name)]));
  return (v) => m.get(text(v).toUpperCase()) || text(v);
}

// ── Values ─────────────────────────────────────────────────

/** "YYYYMMDD" from YYYY-MM-DD, YYYYMMDD or DDMMYYYY; null when it is no date. */
function ymd(v) {
  const d = text(v).replace(/[T ].*$/, "").replace(/\D/g, "");
  if (d.length !== 8) return null;
  const ok = (s) => {
    const [y, m, day] = [+s.slice(0, 4), +s.slice(4, 6), +s.slice(6)];
    const t = new Date(Date.UTC(y, m - 1, day));
    return y >= 1900 && y <= 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
  };
  if (ok(d)) return d;
  const turned = d.slice(4) + d.slice(2, 4) + d.slice(0, 2);
  return ok(turned) ? turned : null;
}

const plain = { form: text, hr: (v) => text(v).toUpperCase() };
const phone = { form: (v) => text(v).replace(/\s/g, ""), hr: (v) => text(v).replace(/\s/g, "") };
const date = { form: ymd, hr: (v) => ymd(v) || text(v) };
const coded = (name) => ({
  form: (v, look) => look[name].code(v),
  hr: (v, look) => look[name].code(v) || text(v).toUpperCase(),
});

const officersOnly = (p) => String(p.payrollclass) === "1";

/** ef_personalinfos → hr_employees. bank: moved together or not at all. */
const PERSON_FIELDS = Object.freeze([
  { label: "Surname", from: "Surname", to: "Surname", ...plain },
  { label: "Other names", from: "OtherName", to: "OtherName", ...plain },
  { label: "Rank", from: "Rank", to: "Title", ...coded("title") },
  { label: "Date of birth", from: "Birthdate", to: "Birthdate", ...date },
  { label: "Marital status", from: "MaritalStatus", to: "MaritalStatus", ...coded("marital") },
  { label: "Religion", from: "religion", to: "religion", ...coded("religion") },
  { label: "Phone", from: "gsm_number", to: "gsm_number", ...phone },
  { label: "Email", from: "email", to: "email", signIn: true, ...plain },
  { label: "Home address", from: "home_address", to: "HOMEADDR", ...plain },
  { label: "State of origin", from: "StateofOrigin", to: "StateofOrigin", ...coded("state"),
    form: (v, look) => look.state.code(look.efState(v)), show: (v, look) => look.efState(v) },
  { label: "LGA", from: "LocalGovt", to: "LocalGovt",
    form: (v, look, p) => look.lga(look.state.code(look.efState(p.StateofOrigin))).code(look.efLga(v)),
    hr: (v) => text(v).toUpperCase(), show: (v, look) => look.efLga(v) },
  { label: "Command", from: "command", to: "command", ...coded("command"),
    form: (v, look) => look.command.code(look.efCommand(v)), show: (v, look) => look.efCommand(v) },
  { label: "Ship / unit", from: "ship", to: "Location", ...coded("unit") },
  { label: "Specialisation", from: "specialisation", to: "specialisation", ...coded("specialisation") },
  { label: "Entry mode", from: "entry_mode", to: "entry_mode", ...coded("entrymode") },
  { label: "Date of commissioning", from: "advanceDate", to: "dateconfirmed", when: officersOnly, ...date },
  { label: "Current appointment", from: "entitlement", to: "Jobtitle", when: officersOnly, ...plain },
  { label: "Bank", from: "Bankcode", to: "Bankcode", bank: true, ...coded("bank") },
  { label: "Account number", from: "BankACNumber", to: "BankACNumber", bank: true, ...phone },
]);

// Not in py_emplhistory before 20261229_090000: a snapshot without a value may
// only mean it was not recorded.
const LATE_HISTORY = new Set(["gsm_number", "religion"]);

/** The first snapshot at or after submission, i.e. the record before HR's later edits. */
function timingFor(submitted, history) {
  const snapshot = submitted ? (history || []).find((h) => String(h.period) >= submitted) : null;
  return { submitted: submitted || null, snapshot: snapshot || null };
}

/**
 * Did HR change this column after the form was submitted?
 * @param {object} timing { submitted: "YYYYMMDDHHMM"|null, snapshot: object|null }
 * @returns {"no"|"yes"|"unknown"}
 */
function changedInHr(field, hr, timing, look) {
  if (!timing.submitted) return "unknown";
  const snap = timing.snapshot;
  if (!snap) return "no";
  const now = field.hr(hr[field.to], look);
  if (!(field.to in snap)) return "unknown";
  if (LATE_HISTORY.has(field.to) && !text(snap[field.to]) && now) return "unknown";
  return field.hr(snap[field.to], look) === now ? "no" : "yes";
}

function planPerson({ person, hr, timing, look, limits, protectedEmail }) {
  const out = [];
  for (const f of PERSON_FIELDS) {
    if (f.when && !f.when(person)) continue;
    const raw = person[f.from];
    if (!text(raw)) continue;
    const old = text(hr[f.to]);
    const row = {
      table: "hr_employees", column: f.to, label: f.label, bank: !!f.bank,
      from: old, to: null, form: f.show ? f.show(raw, look) : text(raw),
    };
    const value = f.form(raw, look, person);
    if (!value) {
      out.push({ ...row, outcome: OUTCOME.UNMATCHED });
      continue;
    }
    row.to = value;
    if (f.hr(old, look) === f.hr(value, look)) continue; // nothing to change
    const max = limits[f.to];
    if (max && value.length > max) {
      out.push({ ...row, outcome: OUTCOME.TOO_LONG, max });
      continue;
    }
    if (f.signIn && protectedEmail) {
      out.push({ ...row, outcome: OUTCOME.PROTECTED });
      continue;
    }
    const changed = changedInHr(f, hr, timing, look);
    let outcome = OUTCOME.UPDATE;
    if (changed === "yes") outcome = OUTCOME.PAYROLL_WINS;
    else if (changed === "unknown" && old) outcome = OUTCOME.UNKNOWN; // blank HR has nothing to lose
    out.push({ ...row, outcome });
  }

  // A bank code with someone else's account number is worse than an old pair.
  const bank = PERSON_FIELDS.filter((f) => f.bank);
  const rows = out.filter((r) => r.bank);
  const whole = bank.every((f) => text(person[f.from]));
  const held = rows.find((r) => r.outcome !== OUTCOME.UPDATE);
  let result = out;
  if (!whole) result = out.filter((r) => !r.bank);
  else if (held) {
    result = out.map((r) =>
      r.bank && r.outcome === OUTCOME.UPDATE ? { ...r, outcome: held.outcome, pair: true } : r);
  }
  return result.map(({ bank: _b, ...r }) => r);
}

// ── Family ─────────────────────────────────────────────────

const words = (v) => text(v).toUpperCase().replace(/[^A-Z0-9 ]/g, "").split(" ").filter(Boolean);
const sameName = (a, b) => !!key(a) && words(a).sort().join(" ") === words(b).sort().join(" ");

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** One name's words all in the other, or one letter different. */
function similarName(a, b) {
  const [x, y] = [words(a), words(b)];
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.every((w) => long.includes(w))) return true;
  const [p, q] = [x.sort().join(""), y.sort().join("")];
  return Math.min(p.length, q.length) >= 5 && distance(p, q) <= 1;
}

/** HR family rows carry their own dates. */
const touchedAfter = (row, timing) =>
  !timing.submitted || (!!row.changed && String(row.changed) >= timing.submitted);

function splitName(full) {
  const [first, ...rest] = text(full).split(" ");
  return { FirstName: first || "", LastName: rest.join(" ") };
}

function familyValues(table, pairs, limits) {
  const values = {};
  const issues = [];
  for (const [column, label, value, form] of pairs) {
    if (form && !value) {
      issues.push({ table, column, label, from: "", to: null, form: text(form), outcome: OUTCOME.UNMATCHED });
    } else if (value) {
      const max = limits[column];
      if (max && value.length > max) {
        issues.push({ table, column, label, from: "", to: value, form: value, outcome: OUTCOME.TOO_LONG, max });
      } else values[column] = value;
    }
  }
  return { values, issues };
}

const DIGITS = new Set(["MobileNumber", "HomeNumber", "spphone"]);

/**
 * One NOK or spouse.
 * @param rows   that person's HR rows: { id, active, changed, name, ...columns }
 * @param slot   the active HR row this one would replace, if any
 */
function planOne({ table, label, name, pairs, rows, slot, timing, limits, extra = {} }) {
  const { values, issues } = familyValues(table, pairs, limits);
  const tag = { table, label, name: text(name) };
  const match = rows.find((r) => r.active && sameName(r.name, name));
  if (match) {
    const keep = touchedAfter(match, timing);
    const changes = [];
    for (const [column, value] of Object.entries({ ...values, ...extra })) {
      const old = text(match[column]);
      const norm = DIGITS.has(column) ? phone.hr : plain.hr;
      if (norm(old) === norm(value)) continue;
      changes.push({
        table, column, label: `${label}: ${(pairs.find((p) => p[0] === column) || [])[1] || column}`,
        from: old, to: value, form: value,
        outcome: keep && old ? OUTCOME.PAYROLL_WINS : OUTCOME.UPDATE,
      });
    }
    return { ...tag, action: "update", id: match.id, changes: [...changes, ...issues] };
  }
  // HR removed this person, or put someone else in their place, after submission.
  const gone = rows.find((r) => !r.active && sameName(r.name, name) && touchedAfter(r, timing));
  if (gone || (slot && touchedAfter(slot, timing))) {
    return {
      ...tag, action: "keep", id: slot ? slot.id : null,
      changes: [{ table, column: null, label, from: slot ? text(slot.name) : "", to: text(name), form: text(name),
        outcome: OUTCOME.PAYROLL_WINS }],
    };
  }
  return {
    ...tag, action: slot ? "replace" : "add", id: slot ? slot.id : null, values: { ...values, ...extra },
    changes: [{ table, column: null, label, from: slot ? text(slot.name) : "", to: text(name), form: text(name),
      outcome: OUTCOME.UPDATE }, ...issues],
  };
}

function planFamily({ nok, spouse, children, hrNok, hrSpouse, hrChildren, timing, look, limits }) {
  const plan = [];

  const taken = new Set();
  const noks = (nok || []).filter((n) => text(n.full_name)).sort((a, b) => a.nok_order - b.nok_order);
  // Rows the form still names are never the one to replace (primary and
  // alternate swapped round).
  const named = new Set((hrNok || []).filter((r) => noks.some((n) => sameName(r.name, n.full_name))).map((r) => r.id));
  for (const n of noks) {
    const type = Number(n.nok_order) === 2 ? "Alternate" : "Main";
    const free = (hrNok || []).filter((r) => !taken.has(r.id));
    const slot = free.find((r) => r.active && !named.has(r.id) && (text(r.NextofkinType) || "Main").toLowerCase() === type.toLowerCase());
    const { FirstName, LastName } = splitName(n.full_name);
    const item = planOne({
      table: "nextofkin", label: type === "Main" ? "Next of kin" : "Alternate next of kin",
      name: n.full_name, rows: free, slot, timing, limits: limits.nextofkin, extra: { NextofkinType: type },
      pairs: [
        ["RShipcode", "relationship", look.relationship.code(n.relationship), n.relationship],
        ["MobileNumber", "phone 1", phone.form(n.phone1)],
        ["HomeNumber", "phone 2", phone.form(n.phone2)],
        ["EmailAddress", "email", text(n.email)],
        ["FullAddress", "address", text(n.address)],
      ],
    });
    if (item.values) Object.assign(item.values, { FirstName, LastName });
    if (item.id) taken.add(item.id);
    plan.push(item);
  }

  if (spouse && text(spouse.full_name)) {
    const item = planOne({
      table: "spouse", label: "Spouse", name: spouse.full_name, rows: hrSpouse || [],
      slot: (hrSpouse || []).find((r) => r.active), timing, limits: limits.spouse,
      pairs: [["spphone", "phone", phone.form(spouse.phone1)], ["spemail", "email", text(spouse.email)]],
    });
    if (item.values) item.values.spname = text(spouse.full_name);
    plan.push(item);
  }

  const used = new Set();
  const kids = (children || []).filter((c) => text(c.child_name));
  // Exact names first, so a look-alike cannot take a sibling's record.
  const left = kids.filter((c) => {
    const hit = (hrChildren || []).find((r) => !used.has(r.id) && r.active && sameName(r.name, c.child_name));
    if (hit) used.add(hit.id);
    return !hit;
  });
  for (const c of left) {
    const base = { table: "children", label: "Child", name: text(c.child_name) };
    const row = (outcome, from) => ({ table: "children", column: null, label: "Child", from, to: base.name, form: base.name, outcome });
    const gone = (hrChildren || []).find((r) => !r.active && sameName(r.name, c.child_name) && touchedAfter(r, timing));
    const like = (hrChildren || []).find((r) => !used.has(r.id) && r.active && similarName(r.name, c.child_name));
    if (gone) plan.push({ ...base, action: "keep", id: gone.id, changes: [row(OUTCOME.PAYROLL_WINS, "")] });
    else if (like) {
      used.add(like.id);
      plan.push({ ...base, action: "keep", id: like.id, changes: [row(OUTCOME.SIMILAR, text(like.name))] });
    } else plan.push({ ...base, action: "add", id: null, values: { chname: base.name }, changes: [row(OUTCOME.UPDATE, "")] });
  }

  return plan.filter((p) => p.changes.length);
}

/** Everything one confirmed form would do, or { noHr: true }. */
function planForm(input) {
  if (!input.hr) return { noHr: true, changes: [], family: [] };
  const fields = planPerson({ ...input, limits: input.limits.hr_employees });
  const family = planFamily(input);
  return { noHr: false, fields, family, changes: [...fields, ...family.flatMap((f) => f.changes)] };
}

module.exports = {
  OUTCOME, PERSON_FIELDS, buildLookup, buildNames, ymd, sameName, similarName, splitName,
  timingFor, planPerson, planFamily, planForm,
};
