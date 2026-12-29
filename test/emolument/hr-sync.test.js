// Unit tests for what a confirmed emolument form changes in the HR tables.
//   node --test test/emolument/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { OUTCOME, buildLookup, buildNames, ymd, planPerson, planForm, similarName, splitName, timingFor } =
  require("../../routes/user-dashboard/emolument/admin/hr-sync/hr-sync.rules");

const L = (o, max) => buildLookup(Object.entries(o).map(([code, name]) => ({ code, name })), max);
const N = (o) => buildNames(Object.entries(o).map(([code, name]) => ({ code, name })));
const lagos = L({ "011": "Ikeja", "012": "Badagry" });
const none = L({});
const look = {
  title: L({ LT: "Lieutenant", CDR: "Commander" }), marital: L({ S: "Single", M: "Married" }),
  religion: L({ C: "Christianity", I: "Islam" }), state: L({ LA: "Lagos", KN: "Kano" }),
  lga: (s) => (s === "LA" ? lagos : none), command: L({ WNC: "Western Naval Command" }),
  unit: L({ U1: "NNS BEECROFT", U2: "NNS QUORRA" }), specialisation: L({ Logistics: "Logistics" }),
  entrymode: L({ DSSC: "Direct Short Service" }), bank: L({ "044": "044", "058": "058" }),
  relationship: L({ BR: "Brother", SI: "Sister" }),
  efState: N({ 25: "Lagos" }), efLga: N({ 500: "IKEJA" }), efCommand: N({ W: "Western Naval Command" }),
};
const limits = { hr_employees: { Surname: 20, HOMEADDR: 50, gsm_number: 15 }, nextofkin: {}, spouse: {}, children: {} };
const SUBMITTED = "202603101200";
const clean = { submitted: SUBMITTED, snapshot: null };
const plan = (person, hr, timing = clean, extra = {}) =>
  planPerson({ person: { payrollclass: "1", ...person }, hr, timing, look, limits: limits.hr_employees, ...extra });
const outcome = (rows, column) => rows.find((r) => r.column === column)?.outcome;

test("form ids and names become payroll codes", () => {
  const rows = plan(
    { Rank: "CDR", MaritalStatus: "Married", religion: "Islam", StateofOrigin: "25", LocalGovt: "500", command: "W", ship: "NNS Quorra", Birthdate: "19800501" }, {});
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.column, r.to])), {
    Title: "CDR", MaritalStatus: "M", religion: "I", StateofOrigin: "LA", LocalGovt: "011", command: "WNC", Location: "U2", Birthdate: "19800501" });
});

test("the same value held another way in HR is not a change", () => {
  assert.deepEqual(plan({ Rank: "LT", religion: "Islam", Surname: "Bello", gsm_number: "0803 111 2222", Birthdate: "19800501" },
    { Title: "Lieutenant", religion: "Islam", Surname: "BELLO ", gsm_number: "08031112222", Birthdate: "01051980" }), []);
});

test("blank form values are ignored; unknown and over-long ones are reported, not cut", () => {
  const rows = plan({ Surname: " ", home_address: "x".repeat(51), ship: "NNS NOWHERE" }, { Surname: "Bello", Location: "U1" });
  assert.equal(rows.length, 2);
  assert.equal(outcome(rows, "HOMEADDR"), OUTCOME.TOO_LONG);
  assert.equal(outcome(rows, "Location"), OUTCOME.UNMATCHED);
});

test("no HR edit after submission: the form wins, phone and religion included", () => {
  const rows = plan({ gsm_number: "0802", religion: "Islam" }, { gsm_number: "0801", religion: "C" });
  assert.ok(rows.every((r) => r.outcome === OUTCOME.UPDATE));
});

test("edited after submission: only the fields HR changed are kept", () => {
  const t = { submitted: SUBMITTED, snapshot: { Title: "LT", command: "OLD" } };
  const rows = plan({ Rank: "LT", command: "W" }, { Title: "CDR", command: "OLD" }, t);
  assert.equal(outcome(rows, "Title"), OUTCOME.PAYROLL_WINS);
  assert.equal(outcome(rows, "command"), OUTCOME.UPDATE);
});

test("phone the history did not record: HR kept, unless HR is blank", () => {
  for (const snapshot of [{}, { gsm_number: null }]) {
    const t = { submitted: SUBMITTED, snapshot };
    assert.equal(outcome(plan({ gsm_number: "0802" }, { gsm_number: "0801" }, t), "gsm_number"), OUTCOME.UNKNOWN);
    assert.equal(outcome(plan({ gsm_number: "0802" }, { gsm_number: "" }, t), "gsm_number"), OUTCOME.UPDATE);
  }
});

test("history before submission does not count; the first one after does", () => {
  const h = [{ period: "202602010900", v: 1 }, { period: "202603200900", v: 2 }, { period: "202604010900", v: 3 }];
  assert.equal(timingFor(SUBMITTED, h).snapshot.v, 2);
  assert.equal(timingFor(SUBMITTED, h.slice(0, 1)).snapshot, null);
  assert.equal(timingFor(null, h).submitted, null);
});

test("bank and account number move together or not at all", () => {
  const form = { Bankcode: "058", BankACNumber: "222" };
  const hr = { Bankcode: "044", BankACNumber: "111" };
  assert.ok(plan(form, hr).every((r) => r.outcome === OUTCOME.UPDATE));
  const t = { submitted: SUBMITTED, snapshot: { Bankcode: "044", BankACNumber: "000" } };
  assert.ok(plan(form, hr, t).every((r) => r.outcome === OUTCOME.PAYROLL_WINS));
  assert.deepEqual(plan({ Bankcode: "058" }, hr), []);
  assert.ok(plan({ ...form, Bankcode: "999" }, hr).every((r) => r.outcome === OUTCOME.UNMATCHED));
});

test("administrators keep their sign-in e-mail; ratings have no commissioning date", () => {
  assert.equal(outcome(plan({ email: "new@x" }, { email: "old@x" }, clean, { protectedEmail: true }), "email"), OUTCOME.PROTECTED);
  assert.deepEqual(plan({ payrollclass: "3", advanceDate: "20100101", entitlement: "CO" }, {}), []);
});

test("pay-affecting columns are never planned", () => {
  const rows = plan({ DateEmpl: "20000101", seniorityDate: "20200101", gradelevel: "09", TaxCode: "1" }, {});
  assert.deepEqual(rows, []);
});

test("lookups: cut payroll names match, ambiguous ones do not", () => {
  assert.equal(L({ FC: "FEDERAL CAPITAL" }, 15).code("Federal Capital Territory"), "FC");
  assert.equal(L({ A: "Same", B: "SAME" }).code("same"), null);
  assert.equal(L({ LA: "Lagos" }, 15).code("Lagos Island"), null);
});

test("dates", () => {
  assert.equal(ymd("2010-02-03"), "20100203");
  assert.equal(ymd("03022010"), "20100203");
  assert.equal(ymd("20101340"), null);
});

const family = (o, timing = clean) =>
  planForm({ person: {}, hr: {}, timing, look, limits, ...o }).family;
const hrNok = (o) => ({ id: 1, active: 1, name: "Musa Bello", NextofkinType: "Main", changed: "202501010000", ...o });

test("next of kin: added, updated in place, or replaced", () => {
  const nok = [{ nok_order: 1, full_name: "Bello Musa Ali", relationship: "Brother", phone1: "0801" }];
  const [add] = family({ nok });
  assert.equal(add.action, "add");
  assert.deepEqual(add.values, { RShipcode: "BR", MobileNumber: "0801", NextofkinType: "Main", FirstName: "Bello", LastName: "Musa Ali" });
  const same = family({ nok, hrNok: [hrNok({ name: "Ali Musa Bello", MobileNumber: "0700", RShipcode: "BR" })] });
  assert.equal(same[0].action, "update");
  assert.deepEqual(same[0].changes.map((c) => [c.column, c.outcome]), [["MobileNumber", "update"]]);
  assert.equal(family({ nok, hrNok: [hrNok({ name: "Someone Else" })] })[0].action, "replace");
});

test("next of kin changed in HR after submission is kept", () => {
  const nok = [{ nok_order: 1, full_name: "New Person", phone1: "0801" }];
  assert.equal(family({ nok, hrNok: [hrNok({ changed: "202604010000" })] })[0].action, "keep");
});

test("primary and alternate swapped: both updated, nobody replaced", () => {
  const nok = [{ nok_order: 1, full_name: "Ann Obi" }, { nok_order: 2, full_name: "Musa Bello" }];
  const f = family({ nok, hrNok: [hrNok(), hrNok({ id: 2, name: "Ann Obi", NextofkinType: "Alternate" })] });
  assert.deepEqual(f.map((x) => [x.id, x.action]), [[2, "update"], [1, "update"]]);
});

test("children: new ones added, look-alikes held, none removed", () => {
  const f = family({
    children: [{ child_name: "Aisha Bello" }, { child_name: "Yusuf" }, { child_name: "Zainab Bello" }],
    hrChildren: [{ id: 1, active: 1, name: "Bello Aisha" }, { id: 2, active: 1, name: "Yusuf Bello" }, { id: 3, active: 1, name: "Older Child" }],
  });
  assert.deepEqual(f.map((x) => [x.name, x.action, x.changes[0].outcome]),
    [["Yusuf", "keep", "similar"], ["Zainab Bello", "add", "update"]]);
  assert.ok(!similarName("Aisha Bello", "Musa Bello"));
});

test("a child HR removed after submission is not added back", () => {
  const f = family({ children: [{ child_name: "Aisha" }], hrChildren: [{ id: 1, active: 0, name: "Aisha", changed: "202604010000" }] });
  assert.equal(f[0].action, "keep");
});

test("a split name joins back unchanged; no HR record plans nothing", () => {
  const { FirstName, LastName } = splitName("Musa  Ali Bello");
  assert.equal(`${FirstName} ${LastName}`, "Musa Ali Bello");
  assert.equal(planForm({ hr: null }).noHr, true);
});
