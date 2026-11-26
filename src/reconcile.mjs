// Delayed conversions.
//
// This is the awkward half of the idea, and the part worth reusing. An
// exposure happens the instant an edit arrives; whether it was reverted is
// only knowable an hour later. So conversions arrive late, out of order, and
// for identities the SDK stopped thinking about long ago.
//
// Three rules it follows:
//
//  - The window is measured from the EDIT's timestamp, not from when we
//    assigned it. Pre-registered as 60 minutes after the edit.
//  - A conversion fires ONLY for edits an arm flagged. An arm that says FINE
//    to everything therefore scores zero, which is the whole reason the
//    primary metric is defined this way.
//  - A revision we cannot read back is "unknown", never "not reverted".
//    Guessing would quietly inflate the guardrail.
import {
  REVERT_WINDOW_MS, METRIC_PRIMARY, METRIC_GUARDRAIL,
} from "./config.mjs";
import { revertedMap, findReverter } from "./wikipedia.mjs";
import * as flagsmith from "./flagsmith.mjs";
import { readAll, rewriteAll } from "./store.mjs";

const SUSPICIOUS = "SUSPICIOUS";

/** Rows past their window that have not been resolved yet. */
function due(rows, nowMs) {
  return rows.filter((r) =>
    r.outcome === undefined &&
    !r.error &&
    Date.parse(r.editedAt) + REVERT_WINDOW_MS <= nowMs);
}

/**
 * One pass. Safe to call repeatedly; it only ever resolves rows whose window
 * has closed, and stamps them so they are never counted twice.
 */
export async function reconcilePass({ verbose = true, traceReverters = true } = {}) {
  const rows = readAll();
  const nowMs = Date.now();
  const pending = due(rows, nowMs);
  const say = (...a) => { if (verbose) console.log(...a); };

  if (!pending.length) {
    const waiting = rows.filter((r) => r.outcome === undefined && !r.error).length;
    say(`  reconcile: nothing due (${waiting} still inside their 60-minute window)`);
    return { resolved: 0, fired: 0 };
  }

  const map = await revertedMap(pending.map((r) => r.revid));

  let fired = 0, reverted = 0, unknown = 0;
  for (const row of pending) {
    const was = map.get(row.revid);

    if (was === undefined) {
      row.outcome = "unknown";          // deleted or suppressed: not evidence
      row.resolvedAt = new Date().toISOString();
      unknown += 1;
      continue;
    }

    row.outcome = was ? "reverted" : "not_reverted";
    row.resolvedAt = new Date().toISOString();
    if (was) reverted += 1;

    // Only a flagged edit can convert. This is deliberate and pre-registered.
    if (row.verdict === SUSPICIOUS) {
      const metric = was ? METRIC_PRIMARY : METRIC_GUARDRAIL;
      flagsmith.conversion(metric, row.revid);
      row.conversion = metric;
      fired += 1;
    } else {
      row.conversion = null;
    }

    // Reporting only, for pre-registered limitation 2 (are we re-deriving a
    // bot's rules?). Never feeds a metric.
    if (was && traceReverters) {
      const who = await findReverter(row.revid, row.pageid, row.title);
      if (who) {
        row.revertedBy = who.isBot ? "bot" : "human";
        row.revertedAt = who.timestamp;
        row.revertMinutes = Math.round(
          (Date.parse(who.timestamp) - Date.parse(row.editedAt)) / 60000);
      }
    }
  }

  rewriteAll(rows);
  await flagsmith.flush();   // buffered events are lost if the process dies

  say(`  reconcile: resolved ${pending.length} (${reverted} reverted, ${unknown} unknown), fired ${fired} conversions`);
  return { resolved: pending.length, fired, reverted, unknown };
}

/** Counts for the monitor and the final write-up. */
export function tally() {
  const rows = readAll();
  const arms = {};
  for (const r of rows) {
    const a = (arms[r.arm] ??= {
      exposures: 0, flagged: 0, errors: 0, pending: 0,
      caught_revert: 0, false_alarm: 0, unknown: 0,
      missedReverts: 0, correctlyQuiet: 0,
      botReverts: 0, humanReverts: 0,
    });
    a.exposures += 1;
    if (r.error) { a.errors += 1; continue; }
    if (r.verdict === SUSPICIOUS) a.flagged += 1;
    if (r.outcome === undefined) { a.pending += 1; continue; }
    if (r.outcome === "unknown") { a.unknown += 1; continue; }
    if (r.conversion === METRIC_PRIMARY) a.caught_revert += 1;
    else if (r.conversion === METRIC_GUARDRAIL) a.false_alarm += 1;
    else if (r.outcome === "reverted") a.missedReverts += 1;   // said FINE, was reverted
    else a.correctlyQuiet += 1;                                 // said FINE, was not
    if (r.revertedBy === "bot") a.botReverts += 1;
    if (r.revertedBy === "human") a.humanReverts += 1;
  }
  return { total: rows.length, arms };
}

// --- CLI ------------------------------------------------------------------
// pathToFileURL, not string surgery: this path contains spaces, and
// import.meta.url percent-encodes them, so a hand-built comparison never
// matches and the CLI block silently never runs.
const { pathToFileURL } = await import("node:url");
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { assertSecrets } = await import("./config.mjs");
  assertSecrets();
  await flagsmith.init();
  const r = await reconcilePass();
  console.log("");
  const t = tally();
  for (const [arm, a] of Object.entries(t.arms)) {
    console.log(`  ${arm}:`);
    console.log(`    exposures        ${a.exposures}  (${a.pending} awaiting their window)`);
    console.log(`    flagged          ${a.flagged}`);
    console.log(`    caught_revert    ${a.caught_revert}   <- primary`);
    console.log(`    false_alarm      ${a.false_alarm}   <- guardrail`);
    console.log(`    missed reverts   ${a.missedReverts}`);
    console.log(`    errors           ${a.errors}`);
    if (a.botReverts + a.humanReverts) {
      console.log(`    reverts by       ${a.humanReverts} human / ${a.botReverts} bot`);
    }
  }
  // close() rather than process.exit(): it stops the event processor's timer
  // and sends what is buffered, so the process can end on its own.
  await flagsmith.close(15_000);
}
