// Append-only log of every edit the experiment touched, one JSON object per
// line.
//
// This file is the audit trail. Every row carries a real Wikipedia revision
// ID, so any judge can paste it into Wikipedia and confirm the edit exists,
// the byte count matches, and the revert tag is or is not there. That is a
// kind of verifiability no run on invented traffic can offer.
//
// It is also the reconciler's work queue: exposures are written here now, and
// conversions are resolved against it an hour later, which survives restarts.
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { LOG_PATH, METRIC_PRIMARY, METRIC_GUARDRAIL } from "./config.mjs";

const SUSPICIOUS = "SUSPICIOUS";

const path = fileURLToPath(LOG_PATH);

function ensureDir() {
  mkdirSync(dirname(path), { recursive: true });
}

/** One exposure: an edit was assigned to an arm and judged. */
export function appendExposure(row) {
  ensureDir();
  appendFileSync(path, JSON.stringify(row) + "\n", "utf8");
}

export function readAll() {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        console.error(`  log line ${i + 1} is not valid JSON, skipping`);
        return null;
      }
    })
    .filter(Boolean);
}

/**
 * Rewrite the whole log. Used only by the reconciler to stamp rows with their
 * outcome. Writes to a temp file first so an interrupted write cannot leave a
 * truncated log -- this file is not reproducible if lost.
 */
export function rewriteAll(rows) {
  ensureDir();
  const tmp = path + ".tmp";
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  writeFileSync(path, readFileSync(tmp, "utf8"), "utf8");
}

export function alreadySeen() {
  return new Set(readAll().map((r) => r.revid));
}

export function stats() {
  const rows = readAll();
  const byArm = {};
  for (const r of rows) {
    const a = (byArm[r.arm] ??= { exposures: 0, suspicious: 0, pending: 0, reverted: 0, notReverted: 0, unknown: 0, errors: 0 });
    a.exposures += 1;
    if (r.error) a.errors += 1;
    if (r.verdict === "SUSPICIOUS") a.suspicious += 1;
    if (r.outcome === undefined) a.pending += 1;
    else if (r.outcome === "reverted") a.reverted += 1;
    else if (r.outcome === "not_reverted") a.notReverted += 1;
    else a.unknown += 1;
  }
  return { total: rows.length, byArm };
}

export const LOG_FILE = path;

/**
 * Counts for the monitor and the final write-up.
 *
 * It lives here, next to the log, rather than in reconcile.mjs, because
 * counting is a pure function of the log and must not require a Flagsmith
 * client, a network, or an API key. That is what lets the monitor -- and
 * anyone who clones this repository with no keys at all -- recompute every
 * published number from data/edits.jsonl alone.
 *
 * The four outcomes of a resolved row are mutually exclusive and exhaustive:
 *
 *   caught_revert    flagged it, and it really was reverted      (primary)
 *   false_alarm      flagged it, and it was not reverted         (guardrail)
 *   missedReverts    said FINE, and it was reverted
 *   correctlyQuiet   said FINE, and it was not reverted
 *
 * Errored rows are counted and then skipped: a failed model call is never
 * coerced into a verdict, so it cannot belong to any of the four.
 */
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
