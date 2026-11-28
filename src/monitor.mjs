// The monitor: a live read-only view of the experiment.
//
//   node src/monitor.mjs          then open http://127.0.0.1:4000
//
// THIS PROCESS NEVER WRITES ANYTHING. It reads data/edits.jsonl, counts it,
// and serves the result. It can be started, stopped and restarted while the
// collector is running without touching it, and it needs no API keys at all --
// so anyone who clones this repository can run it against the committed log
// and see exactly what we saw.
//
// Two deliberate omissions:
//
//   - It does NOT import src/budget.mjs. That module rolls the day over and
//     saves state when it loads, which is a write. The monitor reads
//     data/budget.json directly instead.
//   - It does NOT import src/flagsmith.mjs. Nothing here needs a network, a
//     key, or an SDK. A viewer is not a participant.
//
// Bound to 127.0.0.1 on purpose. This page exposes the whole log and should
// not be reachable from the network.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readAll, tally, LOG_FILE } from "./store.mjs";
import {
  FLAG, KILL_SWITCH, ARM_CONTROL, ARM_TREATMENT, MODEL,
  DIFF_CHARS, TICK_MS, REVERT_WINDOW_MS, DAILY_TOKEN_CEILING, STOP_AT,
  METRIC_PRIMARY, METRIC_GUARDRAIL,
} from "./config.mjs";

const PORT = Number(process.env.PORT) || 4000;
const PAGE = new URL("../monitor/index.html", import.meta.url);

/** Exposures needed per arm before Flagsmith will report. Pre-registered. */
const REPORTING_FLOOR = 50;

/** How many rows the feed shows. The whole log is still counted. */
const FEED_ROWS = 60;

// --- derived numbers ------------------------------------------------------

/**
 * Precision and recall, per arm, computed from the log rather than read off a
 * dashboard -- which is the point. Anyone holding edits.jsonl can rederive
 * every number on this page.
 *
 *   precision = of the edits this arm flagged, how many were really reverted
 *   recall    = of the edits that were really reverted, how many it flagged
 *
 * Both are left null rather than shown as 0 when the denominator is empty. A
 * precision of "0%" and "no flags yet" are very different claims.
 */
function score(a) {
  const flaggedResolved = a.caught_revert + a.false_alarm;
  const realReverts = a.caught_revert + a.missedReverts;
  const resolved = flaggedResolved + a.missedReverts + a.correctlyQuiet;
  return {
    ...a,
    resolved,
    flagRate: a.exposures ? a.flagged / a.exposures : null,
    precision: flaggedResolved ? a.caught_revert / flaggedResolved : null,
    recall: realReverts ? a.caught_revert / realReverts : null,
    realReverts,
  };
}

function budgetState() {
  try {
    const s = JSON.parse(readFileSync(new URL("../data/budget.json", import.meta.url), "utf8"));
    return {
      used: s.used ?? 0, calls: s.calls ?? 0, halts: s.halts ?? 0,
      ceiling: DAILY_TOKEN_CEILING,
      pctUsed: ((s.used ?? 0) / DAILY_TOKEN_CEILING) * 100,
    };
  } catch {
    return { used: 0, calls: 0, halts: 0, ceiling: DAILY_TOKEN_CEILING, pctUsed: 0 };
  }
}

/**
 * Is the collector alive?
 *
 * Inferred, not asked. One edit is admitted every TICK_MS, so a last row much
 * older than that means intake has stopped -- crashed, killed, kill switch
 * closed, or out of budget. The monitor cannot tell which, and says so rather
 * than guessing.
 */
function liveness(rows) {
  if (!rows.length) return { state: "waiting", sinceMs: null };
  const last = Date.parse(rows.at(-1).assignedAt);
  const sinceMs = Date.now() - last;
  // Past the pre-registered stop, no new rows is the CORRECT behaviour, not a
  // fault. Calling that "stalled" reports a planned ending as a failure.
  if (Date.now() >= STOP_AT.getTime()) {
    return { state: "complete", sinceMs, lastAt: rows.at(-1).assignedAt,
             stoppedAt: STOP_AT.toISOString() };
  }
  // two missed ticks is noise; three is a problem
  const state = sinceMs < TICK_MS * 2 ? "live"
    : sinceMs < TICK_MS * 3 ? "slow"
    : "stalled";
  return { state, sinceMs, lastAt: rows.at(-1).assignedAt };
}

function state() {
  const rows = readAll();
  const t = tally();

  const arms = {};
  for (const [name, a] of Object.entries(t.arms)) arms[name] = score(a);

  // The base rate: how often a qualifying edit gets reverted at all. The
  // honest yardstick both arms are measured against, and the number that
  // makes "flag everything" look good on the primary metric alone.
  const resolved = rows.filter((r) => r.outcome === "reverted" || r.outcome === "not_reverted");
  const reverted = resolved.filter((r) => r.outcome === "reverted");

  const feed = rows.slice(-FEED_ROWS).reverse().map((r) => ({
    revid: r.revid,
    title: r.title,
    editedAt: r.editedAt,
    assignedAt: r.assignedAt,
    delta: r.delta,
    arm: r.arm,
    verdict: r.error ? null : r.verdict,
    error: r.error ?? null,
    outcome: r.outcome ?? null,
    conversion: r.conversion ?? null,
    tokens: r.tokens ?? 0,
    evidenceChars: r.evidenceChars ?? null,
    revertedBy: r.revertedBy ?? null,
    revertMinutes: r.revertMinutes ?? null,
    // exactly what Flagsmith returned, so the assignment is auditable here too
    flagsmithVariant: r.flagsmithVariant ?? null,
    flagsmithValue: r.flagsmithValue ?? null,
    // the window closes 60 minutes after the EDIT, not after assignment
    resolvesAt: new Date(Date.parse(r.editedAt) + REVERT_WINDOW_MS).toISOString(),
  }));

  // Rows assigned after their 60-minute revert window had already closed. The
  // arm was not predicting anything for these -- it was judging a settled
  // edit. The defect is fixed and recorded as amendment 04; the count is shown
  // rather than quietly dropped, because the log still contains them.
  const stale = rows.filter(
    (r) => Date.parse(r.assignedAt) - Date.parse(r.editedAt) >= REVERT_WINDOW_MS,
  ).length;

  return {
    now: new Date().toISOString(),
    total: t.total,
    arms,
    stale,
    liveness: liveness(rows),
    baseRate: {
      resolved: resolved.length,
      reverted: reverted.length,
      rate: resolved.length ? reverted.length / resolved.length : null,
    },
    pending: rows.filter((r) => r.outcome === undefined && !r.error).length,
    budget: budgetState(),
    feed,
    config: {
      flag: FLAG, killSwitch: KILL_SWITCH,
      control: ARM_CONTROL, treatment: ARM_TREATMENT,
      model: MODEL, diffChars: DIFF_CHARS,
      tickMinutes: TICK_MS / 60000,
      windowMinutes: REVERT_WINDOW_MS / 60000,
      primary: METRIC_PRIMARY, guardrail: METRIC_GUARDRAIL,
      floor: REPORTING_FLOOR,
      stopAt: STOP_AT.toISOString(),
      logFile: LOG_FILE,
    },
  };
}

// --- server ---------------------------------------------------------------
const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];

  if (path === "/api/state") {
    let body;
    try {
      body = JSON.stringify(state());
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: e.message }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }

  if (path === "/" || path === "/index.html") {
    try {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readFileSync(PAGE));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`could not read ${fileURLToPath(PAGE)}: ${e.message}`);
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  const s = state();
  console.log("");
  console.log("  revertlab monitor  (read-only -- this process writes nothing)");
  console.log("  ------------------------------------------------------------");
  console.log(`  open          http://127.0.0.1:${PORT}`);
  console.log(`  reading       ${LOG_FILE}`);
  console.log(`  rows          ${s.total}`);
  console.log(`  collector     ${s.liveness.state}`);
  console.log("");
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`\n  port ${PORT} is already in use -- the monitor may already be running.`);
    console.error(`  Try:  PORT=4001 node src/monitor.mjs\n`);
    process.exit(1);
  }
  throw e;
});
