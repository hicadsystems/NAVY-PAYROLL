// Unit tests for the emolument cycle Open / Reopen rules.
//   node --test test/emolument/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  checkCycleRules,
  normalizeAudience,
  controlFormtypes,
} = require("../../routes/user-dashboard/emolument/system/cycle-rules");

const row = (Id, processingyear, status, ship = "All") => ({
  Id,
  processingyear: String(processingyear),
  status,
  ship,
});

test("Open: a new year with no cycle is allowed", () => {
  assert.equal(checkCycleRules({ status: "Open", processingyear: "2027", otherRows: [] }), null);
  assert.equal(
    checkCycleRules({ status: "Open", processingyear: "2028", otherRows: [row(1, 2027, "Close")] }),
    null,
  );
});

test("Open: a year already opened (closed or still open) is refused", () => {
  for (const st of ["Close", "Open", "Reopen"]) {
    const msg = checkCycleRules({
      status: "Open",
      processingyear: "2027",
      otherRows: [row(1, 2027, st)],
    });
    assert.match(msg, /already been opened.*Reopen/s, st);
  }
});

test("Open: editing a row that is already Open is allowed; a Close row can't go back to Open", () => {
  const open = row(5, 2027, "Open");
  assert.equal(
    checkCycleRules({ status: "Open", processingyear: "2027", existing: open, otherRows: [] }),
    null,
  );
  const closed = row(5, 2027, "Close");
  assert.match(
    checkCycleRules({ status: "Open", processingyear: "2027", existing: closed, otherRows: [] }),
    /already been opened/,
  );
});

test("Reopen: only a year that already has a cycle", () => {
  assert.equal(
    checkCycleRules({ status: "Reopen", processingyear: "2027", otherRows: [row(1, 2027, "Close")] }),
    null,
  );
  // editing the closed row itself to Reopen
  assert.equal(
    checkCycleRules({
      status: "Reopen",
      processingyear: "2027",
      existing: row(1, 2027, "Close"),
      otherRows: [],
    }),
    null,
  );
  assert.match(
    checkCycleRules({ status: "Reopen", processingyear: "2028", otherRows: [row(1, 2027, "Close")] }),
    /never been opened/,
  );
});

test("Older year can't be opened or reopened (would reset everyone's form)", () => {
  const others = [row(1, 2026, "Close"), row(2, 2027, "Close")];
  assert.match(
    checkCycleRules({ status: "Reopen", processingyear: "2026", otherRows: others }),
    /older than the current cycle 2027/,
  );
  assert.match(
    checkCycleRules({ status: "Open", processingyear: "2025", otherRows: others }),
    /older than the current cycle 2027/,
  );
  // editing the old row itself, to Reopen
  assert.match(
    checkCycleRules({
      status: "Reopen",
      processingyear: "2026",
      existing: others[0],
      otherRows: [others[1]],
    }),
    /older/,
  );
});

test("Close is always allowed", () => {
  assert.equal(
    checkCycleRules({ status: "Close", processingyear: "2020", otherRows: [row(1, 2027, "Open")] }),
    null,
  );
});

test("Audience: Not filled only is kept for Reopen only", () => {
  assert.equal(normalizeAudience("Reopen", "NOT_FILLED"), "NOT_FILLED");
  assert.equal(normalizeAudience("Reopen", "not_filled"), "NOT_FILLED");
  assert.equal(normalizeAudience("Reopen", undefined), "ALL");
  assert.equal(normalizeAudience("Open", "NOT_FILLED"), "ALL");
  assert.equal(normalizeAudience("Close", "NOT_FILLED"), "ALL");
  assert.equal(normalizeAudience("Reopen", "SOMETHING"), null);
});

test("Form types map to the spellings stored in ef_control", () => {
  assert.deepEqual(controlFormtypes("OFFICER"), ["OFFICERS", "OFFICER"]);
  assert.deepEqual(controlFormtypes("RATING"), ["RATINGS", "RATING"]);
  assert.deepEqual(controlFormtypes("TRAINING"), ["TRAINING", "TRAINEES"]);
  assert.equal(controlFormtypes("ALL"), null);
});
