/**
 * FILE: routes/user-dashboard/emolument/admin/hr-sync/hr-sync.service.js
 *
 * Preview of what payroll sync would write to the HR tables. Writes nothing.
 */

"use strict";

const repo = require("./hr-sync.repository");
const { OUTCOME, planForm, timingFor } = require("./hr-sync.rules");

const CHUNK = 500;
const MAX_ATTENTION = 500; // people listed under "needs attention"

const NOT_READY = {
  success: false,
  code: 409,
  message: "The database is not ready for this preview. Run the migration 20261229_090000_emolument_hr_sync on every payroll database.",
};

async function planRows(rows, look, limits) {
  const ids = rows.map((r) => r.serviceNumber);
  const since = rows.map((r) => r.submitted).filter(Boolean).sort()[0];
  const d = await repo.loadPeople(ids, since);
  return rows.map((person) => {
    const k = String(person.serviceNumber).trim().toUpperCase();
    const plan = planForm({
      person, look, limits,
      hr: (d.hr.get(k) || [])[0] || null,
      timing: timingFor(person.submitted, d.history.get(k)),
      protectedEmail: d.officers.has(k),
      nok: d.nok.get(k), spouse: (d.spouse.get(k) || [])[0], children: d.children.get(k),
      hrNok: d.hrNok.get(k), hrSpouse: d.hrSpouse.get(k), hrChildren: d.hrChildren.get(k),
    });
    return {
      serviceNumber: person.serviceNumber,
      name: [person.Surname, person.OtherName].filter(Boolean).join(" "),
      formYear: person.formYear,
      submitted: person.submitted,
      noHr: plan.noHr,
      changes: plan.changes.map(({ table, column, label, from, to, form, outcome, max, pair }) =>
        ({ table, column, label, from, to, form, outcome, max, pair })),
    };
  });
}

/** One page of people, in service number order. */
async function previewPage(classes, page, pageSize, search) {
  if (!(await repo.isReady())) return NOT_READY;
  const size = Math.min(Math.max(parseInt(pageSize, 10) || 25, 1), 100);
  const at = Math.max(parseInt(page, 10) || 1, 1);
  const term = String(search || "").trim().slice(0, 100);
  const total = await repo.countPending(classes, term);
  const rows = await repo.getPending(classes, size, (at - 1) * size, term);
  if (!rows.length) return { success: true, data: { people: [], total, page: at, pageSize: size } };
  const [look, limits] = await Promise.all([repo.loadLookups(), repo.loadLimits()]);
  return { success: true, data: { people: await planRows(rows, look, limits), total, page: at, pageSize: size } };
}

/** Totals over every pending form, the values with no payroll code, and who needs a look. */
async function previewSummary(classes) {
  if (!(await repo.isReady())) return NOT_READY;
  const [look, limits] = await Promise.all([repo.loadLookups(), repo.loadLimits()]);
  const outcomes = Object.fromEntries(Object.values(OUTCOME).map((o) => [o, 0]));
  const unmatched = new Map();
  const attention = [];
  let people = 0;
  let withChanges = 0;
  let noHr = 0;
  let needAttention = 0;

  for (let offset = 0; ; offset += CHUNK) {
    const rows = await repo.getPending(classes, CHUNK, offset);
    if (!rows.length) break;
    for (const p of await planRows(rows, look, limits)) {
      people++;
      if (p.noHr) noHr++;
      if (p.changes.some((c) => c.outcome === OUTCOME.UPDATE)) withChanges++;
      for (const c of p.changes) {
        outcomes[c.outcome]++;
        if (c.outcome === OUTCOME.UNMATCHED) {
          const k = `${c.label}|${c.form.toUpperCase()}`;
          const u = unmatched.get(k) || { label: c.label, value: c.form, people: 0 };
          u.people++;
          unmatched.set(k, u);
        }
      }
      const held = p.changes.filter((c) => c.outcome !== OUTCOME.UPDATE);
      if (p.noHr || held.length) {
        needAttention++;
        if (attention.length < MAX_ATTENTION) attention.push(p);
      }
    }
    if (rows.length < CHUNK) break;
  }
  return {
    success: true,
    data: {
      people, withChanges, noHr, outcomes, needAttention, attention,
      unmatched: [...unmatched.values()].sort((a, b) => b.people - a.people),
    },
  };
}

module.exports = { previewPage, previewSummary };
