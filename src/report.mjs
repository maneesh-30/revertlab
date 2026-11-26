// Turn data/edits.jsonl into the results tables, as Markdown.
//
// Read-only and keyless: no Flagsmith SDK, no Groq, no .env required. It reads
// the log and prints. Nothing here decides the experiment -- Flagsmith's
// Bayesian engine does that, per PREREGISTRATION.md. This script describes
// what the log contains so the description cannot drift from the data.
//
// Amendment 04 of the pre-registration commits us to reporting results BOTH
// WAYS: over all edits, and over only those whose 60-minute revert window was
// still open when they were assigned. That is why every table below is
// computed twice from the same code path rather than once by hand.
//
//   npm run report              both tables, Markdown to stdout
//
import { readFileSync } from "node:fs";
import {
  LOG_PATH, REVERT_WINDOW_MS, ARM_CONTROL, ARM_TREATMENT,
  METRIC_PRIMARY, METRIC_GUARDRAIL,
} from "./config.mjs";

const SUSPICIOUS = "SUSPICIOUS";
const ARMS = [ARM_CONTROL, ARM_TREATMENT];

const rows = readFileSync(LOG_PATH, "utf8").trim().split(/\r?\n/)
  .filter(Boolean).map((l) => JSON.parse(l));

/** Minutes between the edit being made and it being assigned to an arm. */
const intakeAgeMs = (r) => Date.parse(r.assignedAt) - Date.parse(r.editedAt);

/** Was the revert window still open when this edit was assigned? */
const windowOpen = (r) => intakeAgeMs(r) < REVERT_WINDOW_MS;

/**
 * Count one arm's four mutually-exclusive outcomes, plus errors and pending.
 *
 * An errored row is counted as an error and then skipped: it is a real
 * exposure that could never convert, which is exactly why the pre-registration
 * voids the run above 5% of them. It is not folded into any outcome.
 */
function tallyArm(rows, arm) {
  const t = { exposures: 0, flags: 0, caught: 0, falseAlarm: 0, missed: 0,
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
  // null, not zero, when the denominator is empty. "0% precision" and "this arm
  // has never flagged anything" are different claims and must not be conflated.
  const flagged = t.caught + t.falseAlarm;
  const reverts = t.caught + t.missed;
  t.resolved = t.caught + t.falseAlarm + t.missed + t.quiet;
  t.precision = flagged ? t.caught / flagged : null;
  t.recall = reverts ? t.caught / reverts : null;
  t.flagRate = t.exposures ? t.flags / t.exposures : null;
  // The arm's own base revert rate, over its resolved rows only. The two arms
  // see different edits, so their base rates differ by chance; comparing an
  // arm's precision against the pooled rate would be wrong.
  t.baseRate = t.resolved ? reverts / t.resolved : null;
  // POST-HOC and NOT pre-registered. Descriptive only, reported as such: what
  // precision would a coin flipping at this arm's flag rate achieve? It is the
  // arm's own base rate. The ratio says how much the arm's flags beat chance.
  t.chancePrecision = t.baseRate;
  t.lift = t.precision != null && t.baseRate ? t.precision / t.baseRate : null;
  return t;
}

const pct = (x) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);

function table(rows, heading, note) {
  const out = [`### ${heading}`, "", note, "",
    "| | exposures | resolved | flags | `caught_revert` | `false_alarm` | missed | quiet | errors | precision | recall | flag rate |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|"];
  for (const arm of ARMS) {
    const t = tallyArm(rows, arm);
    out.push(`| **${arm}** | ${t.exposures} | ${t.resolved} | ${t.flags} | ` +
      `${t.caught} | ${t.falseAlarm} | ${t.missed} | ${t.quiet} | ${t.errors} | ` +
      `${pct(t.precision)} | ${pct(t.recall)} | ${pct(t.flagRate)} |`);
  }
  out.push("");
  out.push("Against chance — **post-hoc, not pre-registered, descriptive only.** " +
    "A coin flagging at the same rate would score each arm's own base revert rate:");
  out.push("");
  out.push("| | base revert rate | precision | chance would give | ratio |");
  out.push("|---|---|---|---|---|");
  for (const arm of ARMS) {
    const t = tallyArm(rows, arm);
    out.push(`| **${arm}** | ${pct(t.baseRate)} | ${pct(t.precision)} | ` +
      `${pct(t.chancePrecision)} | ${t.lift == null ? "n/a" : t.lift.toFixed(2) + "x"} |`);
  }
  out.push("");
  return out.join("\n");
}

// ---------------------------------------------------------------------------
const open = rows.filter(windowOpen);
const stale = rows.filter((r) => !windowOpen(r));
const ages = rows.map(intakeAgeMs).map((m) => m / 60000);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

console.log(`# Results

Generated from \`data/edits.jsonl\` at ${new Date().toISOString()}.
**${rows.length} rows.** Primary metric \`${METRIC_PRIMARY}\`, guardrail
\`${METRIC_GUARDRAIL}\`.

Nothing in this file decides the experiment. Flagsmith's Bayesian engine does
that, at the thresholds fixed in PREREGISTRATION.md. This is a description of
what the log contains, generated by \`src/report.mjs\` so that it cannot drift
from the data it describes.

## Intake age

Amendment 04 records a defect that assigned some edits after their revert
window had already closed. Both tables below are therefore reported, as that
amendment committed us to doing.

| | |
|---|---|
| rows | ${rows.length} |
| window still open at assignment | **${open.length}** (${(open.length / rows.length * 100).toFixed(1)}%) |
| window already closed | **${stale.length}** (${(stale.length / rows.length * 100).toFixed(1)}%) |
| intake age, min / mean / max | ${Math.min(...ages).toFixed(1)} / ${mean(ages).toFixed(1)} / **${Math.max(...ages).toFixed(1)} min** |

${table(rows, "All edits", "Every row, including those assigned after their revert window had closed. No row is excluded; no exposure is withdrawn.")}
${table(open, "Window still open at assignment", `Only the ${open.length} rows that were genuine predictions — assigned while the 60-minute window was still open. This is the sample the pre-registration intended.`)}
## Who did the reverting

Pre-registered limitation 2: anti-vandalism bots act within seconds, so for
blatant cases an arm may be re-deriving an existing bot's rules rather than
finding anything. Counted separately for that reason.

| reverted by | count |
|---|---|`);

const by = {};
for (const r of rows) {
  if (r.outcome !== "reverted") continue;
  const k = r.revertedBy ?? "untraced";
  by[k] = (by[k] || 0) + 1;
}
for (const [k, n] of Object.entries(by).sort((a, b) => b[1] - a[1])) {
  console.log(`| ${k} | ${n} |`);
}

const errs = rows.filter((r) => r.error);
const modelExp = rows.filter((r) => r.arm === ARM_TREATMENT).length;
console.log(`
## Failed model calls

Pre-registered void condition: above **5%** of the model arm's exposures, the
run is reported as compromised, because a failed call is an exposure that could
never convert and biases that arm downward.

**${errs.length} of ${modelExp} model exposures = ${(errs.length / (modelExp || 1) * 100).toFixed(1)}%.**
${errs.length / (modelExp || 1) > 0.05 ? "**ABOVE THE THRESHOLD — the run is compromised.**" : "Below the threshold."}
`);
for (const r of errs) console.log(`- \`${r.assignedAt}\` rev ${r.revid} — ${r.error}`);
