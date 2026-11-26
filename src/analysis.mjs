// The counting, in one place.
//
// Both the Markdown report (src/report.mjs) and the published page
// (src/publish.mjs) read from here. That is deliberate: two copies of this
// arithmetic would eventually disagree, and a results page that contradicts
// the report in the same repository would discredit both, however small the
// discrepancy.
//
// Read-only and keyless. Nothing here decides the experiment -- Flagsmith's
// Bayesian engine does that, per PREREGISTRATION.md. This only describes what
// the log contains.
import { readFileSync } from "node:fs";
import {
  LOG_PATH, REVERT_WINDOW_MS, ARM_CONTROL, ARM_TREATMENT,
} from "./config.mjs";

export const SUSPICIOUS = "SUSPICIOUS";
export const ARMS = [ARM_CONTROL, ARM_TREATMENT];

export function loadRows() {
  return readFileSync(LOG_PATH, "utf8").trim().split(/\r?\n/)
    .filter(Boolean).map((l) => JSON.parse(l));
}

/** Milliseconds between the edit being made and it being assigned to an arm. */
export const intakeAgeMs = (r) => Date.parse(r.assignedAt) - Date.parse(r.editedAt);

/**
 * Was the 60-minute revert window still open when this edit was assigned?
 *
 * False means the arm was not predicting anything: the edit had already
 * settled. See amendment 03 in PREREGISTRATION.md. Rows like this are kept and
 * reported separately, never dropped.
 */
export const windowOpen = (r) => intakeAgeMs(r) < REVERT_WINDOW_MS;

/**
 * Count one arm's four mutually-exclusive outcomes, plus errors and pending.
 *
 * An errored row counts as an error and is then skipped: it is a real exposure
 * that could never convert, which is why the pre-registration voids the run
 * above 5% of them. It is not folded into any outcome.
 */
export function tallyArm(rows, arm) {
  const t = { arm, exposures: 0, flags: 0, caught: 0, falseAlarm: 0, missed: 0,
    quiet: 0, pending: 0, errors: 0 };
  for (const r of rows) {
    if (r.arm !== arm) continue;
    t.exposures++;
    if (r.error) { t.errors++; continue; }
    const flagged = r.verdict === SUSPICIOUS;
    if (flagged) t.flags++;
    if (r.outcome === undefined) { t.pending++; continue; }
    if (r.outcome === "reverted") flagged ? t.caught++ : t.missed++;
    else if (r.outcome === "not_reverted") flagged ? t.falseAlarm++ : t.quiet++;
  }
  const flagged = t.caught + t.falseAlarm;
  const reverts = t.caught + t.missed;
  t.resolved = t.caught + t.falseAlarm + t.missed + t.quiet;
  // null, not zero, when the denominator is empty. "0% precision" and "this
  // arm has never flagged anything" are different claims.
  t.precision = flagged ? t.caught / flagged : null;
  t.recall = reverts ? t.caught / reverts : null;
  t.flagRate = t.exposures ? t.flags / t.exposures : null;
  // The arm's OWN base revert rate, over its resolved rows only. The arms see
  // different edits, so their base rates differ by chance; comparing an arm's
  // precision against the pooled rate would be wrong.
  t.baseRate = t.resolved ? reverts / t.resolved : null;
  // POST-HOC and NOT pre-registered. Descriptive only: a coin flagging at this
  // arm's rate would score this arm's base rate. The ratio says by how much
  // the arm's flags beat chance.
  t.lift = t.precision != null && t.baseRate ? t.precision / t.baseRate : null;
  return t;
}

/** Who performed each revert. Pre-registered limitation 2. */
export function reverters(rows) {
  const by = {};
  for (const r of rows) {
    if (r.outcome !== "reverted") continue;
    by[r.revertedBy ?? "untraced"] = (by[r.revertedBy ?? "untraced"] || 0) + 1;
  }
  return by;
}

export const pct = (x, dp = 1) => (x == null ? "n/a" : `${(x * 100).toFixed(dp)}%`);
