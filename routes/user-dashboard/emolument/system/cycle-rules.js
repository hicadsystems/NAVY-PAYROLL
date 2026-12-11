/**
 * FILE: routes/user-dashboard/emolument/system/cycle-rules.js
 *
 * Rules for opening and reopening emolument cycles (ef_control rows).
 * Pure functions — no database — tested in test/emolument/cycle-rules.test.js.
 *
 * WHY THESE RULES
 *   The scheduler (emolument.scheduler.js → archivePreviousCycleIfNeeded)
 *   treats the newest Open/Reopen year as "the current cycle". The moment a
 *   window opens for a year different from the one personnel filled in, it
 *   archives their forms and resets EVERY personnel back to not filled.
 *   So a cycle year is opened once; any later window for that year must be a
 *   Reopen of the same year; and an older year can never be opened again.
 *
 *   Open    — only for a year with no cycle yet (a new cycle).
 *             Editing a row that is already Open (e.g. its dates) is fine.
 *   Reopen  — only for a year that already has a cycle.
 *   Either  — never for a year older than the latest cycle year.
 *   Close   — always allowed.
 *
 * AUDIENCE (who can fill while a window is open)
 *   ALL         everyone whose form is not yet submitted (normal rule)
 *   NOT_FILLED  only personnel who have not filled — offered for Reopen only.
 */

"use strict";

const AUDIENCES = Object.freeze(["ALL", "NOT_FILLED"]);

/**
 * Audience stored on the row: NOT_FILLED only makes sense for a Reopen.
 * @returns {"ALL"|"NOT_FILLED"|null}  null = invalid value
 */
function normalizeAudience(status, audience) {
  const a = String(audience ?? "ALL").trim().toUpperCase() || "ALL";
  if (!AUDIENCES.includes(a)) return null;
  return status === "Reopen" ? a : "ALL";
}

/**
 * @param {object} p
 * @param {string} p.status          "Open" | "Reopen" | "Close" (new value)
 * @param {string|number} p.processingyear  new year
 * @param {object|null} p.existing   the row being edited (null when creating)
 * @param {object[]} p.otherRows     every other ef_control row
 * @returns {string|null}  why the change is refused, or null if allowed
 */
function checkCycleRules({ status, processingyear, existing = null, otherRows = [] }) {
  if (status !== "Open" && status !== "Reopen") return null;

  const year = Number(processingyear);
  const years = otherRows
    .map((r) => Number(r.processingyear))
    .filter((y) => Number.isFinite(y));
  const latest = years.length ? Math.max(...years) : null;

  if (latest !== null && year < latest) {
    return (
      `Cycle ${year} is older than the current cycle ${latest}. ` +
      `Only the latest cycle can be opened or reopened — opening an older year ` +
      `would reset every personnel's form.`
    );
  }

  const editingSameYear =
    !!existing && Number(existing.processingyear) === year;
  const yearAlreadyHasCycle =
    years.includes(year) || editingSameYear;

  if (status === "Open") {
    // Changing dates or notes on a row that is already Open is not a new opening.
    if (editingSameYear && existing.status === "Open") return null;
    if (yearAlreadyHasCycle) {
      return (
        `Cycle ${year} has already been opened. A cycle year can only be opened ` +
        `once — set the status to Reopen instead.`
      );
    }
    return null;
  }

  // Reopen
  if (!yearAlreadyHasCycle) {
    return (
      `Cycle ${year} has never been opened, so it can't be reopened. ` +
      `Check the year, or use Open to start a new cycle.`
    );
  }
  return null;
}

/**
 * ef_control.formtype values that apply to a personnel form type.
 * Callers pass "OFFICER"/"RATING"/"TRAINING" (resolveFormType) or the plural
 * spellings; the table has held both TRAINING and TRAINEES over time.
 * @returns {string[]|null}  null = no form-type filter (ALL)
 */
function controlFormtypes(formtype) {
  const s = String(formtype || "ALL").trim().toUpperCase();
  if (s === "OFFICER" || s === "OFFICERS") return ["OFFICERS", "OFFICER"];
  if (s === "RATING" || s === "RATINGS") return ["RATINGS", "RATING"];
  if (s === "TRAINING" || s === "TRAINEE" || s === "TRAINEES")
    return ["TRAINING", "TRAINEES"];
  return null;
}

module.exports = {
  AUDIENCES,
  normalizeAudience,
  checkCycleRules,
  controlFormtypes,
};
