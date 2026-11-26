// The collector. Admits one real Wikipedia edit every three minutes, asks
// Flagsmith which arm it belongs to, runs that arm, and logs the result.
//
// ORDER OF OPERATIONS MATTERS AND IS NOT ARBITRARY:
//
//   kill switch -> budget -> queue -> evidence -> ASSIGN -> run arm -> log
//
// Assignment is last among the gates because asking Flagsmith is what records
// the exposure. An exposure recorded for an edit we then fail to process is a
// participant who can never convert, and it biases that arm downward. So every
// reason to skip is checked BEFORE the exposure exists, and the budget gate
// asks "could we afford a model call?" regardless of which arm we get, because
// finding out which arm would mean recording the exposure first.
//
//   node src/collect.mjs            run it
//   node src/collect.mjs --dry-run  exercise everything EXCEPT assignment
import {
  TICK_MS, POLL_MS, DIFF_CHARS, STOP_AT, FLAG, REVERT_WINDOW_MS,
  ARM_CONTROL, ARM_TREATMENT, MODEL, assertSecrets,
} from "./config.mjs";
import { recentQualifyingEdits, fetchChange } from "./wikipedia.mjs";
import { rulesArm, modelArm } from "./strategies.mjs";
import * as flagsmith from "./flagsmith.mjs";
import * as budget from "./budget.mjs";
import { appendExposure, alreadySeen, stats, LOG_FILE } from "./store.mjs";
import { reconcilePass, tally } from "./reconcile.mjs";
import * as notify from "./notify.mjs";

/** How often to look for edits whose 60-minute window has closed. */
const RECONCILE_MS = 10 * 60 * 1000;
/** How often to send a progress report to the phone. */
const HEARTBEAT_MS = 30 * 60 * 1000;

const DRY = process.argv.includes("--dry-run");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const log = (...a) => console.log(now(), ...a);

const queue = [];
const seen = alreadySeen();
let admitted = 0;
let failures = 0;

// --- the poller: keeps the queue topped up --------------------------------
async function poll() {
  try {
    const edits = await recentQualifyingEdits();
    // Oldest first, so the next tick takes the first qualifying edit observed
    // since the previous one, as pre-registered. The queue holds only what
    // has been observed since the last tick -- the tick empties it. See the
    // comment on gate 3.
    for (const e of edits.reverse()) {
      if (seen.has(e.revid)) continue;
      seen.add(e.revid);
      queue.push(e);
    }
  } catch (e) {
    log("poll failed:", e.message);
  }
}

// --- one admission --------------------------------------------------------
async function tick() {
  if (Date.now() >= STOP_AT.getTime()) {
    log("STOP_AT reached. Collection is over.");
    await shutdown(0, "reached the pre-registered stop time");
  }

  // gate 1: the kill switch. Closing it stops BOTH arms, by stopping intake.
  let open;
  try {
    open = await flagsmith.killSwitchOpen();
  } catch (e) {
    log("could not read kill switch:", e.message, "- skipping this tick");
    return;
  }
  if (!open) { log("kill switch is CLOSED - skipping"); return; }

  // gate 2: the token budget, applied to both arms alike
  if (!budget.canAdmit()) {
    budget.recordHalt();
    const b = budget.summary();
    log(`budget exhausted (${b.used}/${b.ceiling}) - skipping. Both arms stop together.`);
    return;
  }

  // gate 3: is there anything to admit?
  //
  // THE QUEUE IS EMPTIED, NOT CONSUMED, AND THAT IS THE POINT.
  //
  // PREREGISTRATION.md: "The first qualifying edit observed after each
  // three-minute tick is admitted; every other edit in that window is
  // discarded without being assigned."
  //
  // The first version of this kept them instead. Qualifying edits arrive at
  // ~0.88/min and intake takes one per 3 min, so the backlog grew by about
  // half an edit a minute and the edit at the front aged accordingly: 18
  // minutes old after the first hour, 105 minutes old after the second. Past
  // the 60-minute revert window an arm is no longer predicting whether an
  // edit will be reverted -- it is judging one that has already settled.
  // Nothing leaked (the diff is immutable and never shows the revert) and
  // neither arm was favoured, but the question being asked quietly stopped
  // being the pre-registered one. Deviation note in PREREGISTRATION.md.
  const edit = queue.shift();
  const discarded = queue.length;
  queue.length = 0;
  if (!edit) { log("queue empty - nothing qualifying yet"); return; }

  // Belt and braces. With the queue emptied every tick this cannot fire in
  // normal operation. If it ever does, intake has stalled, and skipping is
  // strictly better than recording an exposure for a settled edit.
  const ageMs = Date.now() - Date.parse(edit.timestamp);
  if (ageMs >= REVERT_WINDOW_MS) {
    log(`rev ${edit.revid}: ${Math.round(ageMs / 60000)} min old, already past its ` +
        `revert window - not admitted`);
    return;
  }

  // evidence, before assignment: if we cannot read the diff we must not
  // record an exposure for an edit we then cannot judge
  let evidence;
  try {
    const ex = await fetchChange(edit.revid, DIFF_CHARS);
    evidence = ex.text;
    edit.evidenceChars = ex.text.length;
    edit.changeParts = ex.added.length + ex.removed.length;
  } catch (e) {
    log(`rev ${edit.revid}: diff unavailable (${e.message}) - not admitted`);
    return;
  }

  // ---- the point of no return: this records the exposure -----------------
  let assignment;
  if (DRY) {
    assignment = { arm: ARM_CONTROL, inExperiment: true, variant: null, value: "(dry run)" };
  } else {
    assignment = await flagsmith.assign(edit.revid);

    if (assignment.arm === null) {
      log("");
      log("FATAL: Flagsmith returned an arm label this code does not recognise.");
      log(`  label       ${JSON.stringify(assignment.label)}`);
      log(`  variant     ${JSON.stringify(assignment.variant)}`);
      log(`  value       ${JSON.stringify(assignment.value)}`);
      log("");
      log(`  Expected one of: ${ARM_CONTROL} / ${ARM_TREATMENT} (or Control / Variant_1).`);
      log("  Guessing would silently route every edit to the control strategy");
      log("  and turn this into an A/A test, so collection stops here.");
      await shutdown(1, `unrecognised arm label ${JSON.stringify(assignment.label)}`);
    }

    if (!assignment.inExperiment) {
      log("");
      log("FATAL: Flagsmith did not enrol this identity.");
      log(`  flag        ${FLAG}`);
      log(`  returned    variant=${assignment.variant} value=${assignment.value}`);
      log(`  why         ${assignment.why ?? "experiment not running, or flag not in an experiment"}`);
      log("");
      log("  No exposure was recorded. Every edit processed in this state is");
      log("  data that silently does not exist, so collection stops here.");
      log("  Start the experiment on this flag in the Flagsmith dashboard.");
      await shutdown(1, "Flagsmith is not enrolling identities - is the experiment running?");
    }
  }

  const arm = assignment.arm;

  // ---- run the assigned arm ---------------------------------------------
  const row = {
    revid: edit.revid, pageid: edit.pageid, title: edit.title,
    editedAt: edit.timestamp, delta: edit.delta,
    evidenceChars: edit.evidenceChars, changeParts: edit.changeParts,
    arm, assignedAt: new Date().toISOString(),
    // exactly what Flagsmith said, kept so the assignment can be audited
    // rather than taken on trust
    flagsmithLabel: assignment.label ?? null,
    flagsmithVariant: assignment.variant ?? null,
    flagsmithValue: assignment.value ?? null,
  };

  try {
    if (arm === ARM_TREATMENT) {
      const out = await withRetry(() => modelArm({ title: edit.title, delta: edit.delta, evidence }));
      row.verdict = out.verdict;
      row.tokens = out.tokens;
      budget.record(out.tokens);
    } else {
      const out = rulesArm({ delta: edit.delta });
      row.verdict = out.verdict;
      row.tokens = 0;
    }
  } catch (e) {
    // A failed call is recorded as a failure, never coerced into a verdict.
    // The pre-registration voids the run if these exceed 5% of arm B.
    row.error = e.message;
    if (e.tokens) budget.record(e.tokens);
    failures += 1;
    log(`rev ${edit.revid}: ${arm} arm FAILED - ${e.message}`);
  }

  // A dry run must never touch the real log. Those rows would be
  // indistinguishable from collected data afterwards.
  if (!DRY) appendExposure(row);
  admitted += 1;
  lastEditAt = row.assignedAt;

  const b = budget.summary();
  const mark = row.error ? "ERR " : row.verdict === "SUSPICIOUS" ? "SUS " : "fine";
  log(
    `#${String(admitted).padStart(4)} rev ${row.revid} ` +
    `[${arm.padEnd(5)}] ${mark} ` +
    `${String(row.delta > 0 ? "+" + row.delta : row.delta).padStart(7)}b ` +
    `${String(row.tokens ?? 0).padStart(4)}tok ` +
    // age is the number that went wrong once; it is on every line now
    `age ${String(Math.round(ageMs / 60000)).padStart(2)}m drop ${String(discarded).padStart(2)} ` +
    `budget ${b.pctUsed}%  ${edit.title.slice(0, 34)}`,
  );

  // the first few assignments get shouted about, so a one-sided split is
  // obvious within minutes instead of tomorrow
  if (admitted <= 6 && !DRY) {
    const s = stats();
    const split = Object.entries(s.byArm).map(([k, v]) => `${k}=${v.exposures}`).join(" ");
    log(`     flagsmith said variant=${JSON.stringify(assignment.variant)} ` +
        `value=${JSON.stringify(assignment.value)} -> arm '${arm}'`);
    log(`     split so far: ${split}`);
  }
}

async function withRetry(fn, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      // a bad verdict or a truncation will not fix itself; only wait on
      // transport and rate-limit failures
      if (!e.status || (e.status !== 429 && e.status < 500)) throw e;
      const wait = 2000 * (i + 1);
      log(`  retrying after ${wait}ms (${e.message.slice(0, 60)})`);
      await sleep(wait);
    }
  }
  throw last;
}

// --- lifecycle ------------------------------------------------------------
let stopping = false;
let lastEditAt = null;

async function heartbeat() {
  try {
    await notify.heartbeat({
      tally: tally(), budget: budget.summary(), lastEditAt, stopAt: STOP_AT,
    });
  } catch (e) { log("heartbeat failed:", e.message); }
}

async function shutdown(code, reason = "") {
  if (stopping) return;
  stopping = true;
  // Send this FIRST. If the close below hangs, the alert still got out.
  if (!DRY) {
    const t = tally();
    await notify.died(
      reason || (code === 0 ? "stopped cleanly" : "exited with an error"),
      `${t.total} edits collected before stopping`,
    );
  }
  log("closing Flagsmith: sending buffered events, with retries...");
  try { if (!DRY) await flagsmith.close(15_000); log("closed cleanly."); }
  catch (e) { log("CLOSE FAILED - buffered events may be lost:", e.message); }
  const s = stats();
  log(`log: ${s.total} rows at ${LOG_FILE}`);
  for (const [a, v] of Object.entries(s.byArm)) {
    log(`  ${a}: ${v.exposures} exposures, ${v.suspicious} flagged, ${v.errors} errors`);
  }
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => shutdown(0, "stopped by hand"));
}
// A crash is the failure most likely to happen unattended, so it must reach
// the phone too. A hard kill (window closed, reboot) cannot -- nothing is left
// to send it, which is why the 30-minute heartbeat is the real watchdog.
process.on("uncaughtException", (e) => {
  log("UNCAUGHT:", e.stack || e.message);
  shutdown(1, `crashed: ${e.message}`);
});
process.on("unhandledRejection", (e) => {
  log("UNHANDLED REJECTION:", e?.stack || String(e));
  shutdown(1, `crashed: ${e?.message ?? String(e)}`);
});

// --- start ----------------------------------------------------------------
console.log("");
console.log("  revertlab collector" + (DRY ? "  [DRY RUN - no exposures recorded]" : ""));
console.log("  ------------------------------------------------------------");
console.log(`  flag          ${FLAG}  (${ARM_CONTROL} vs ${ARM_TREATMENT})`);
console.log(`  model arm     ${MODEL}`);
console.log(`  intake        one edit every ${TICK_MS / 60000} min`);
console.log(`  budget        ${budget.summary().used} / ${budget.summary().ceiling} tokens used today`);
console.log(`  stops at      ${STOP_AT.toISOString()}`);
console.log(`  log           ${LOG_FILE}`);
console.log(`  already have  ${seen.size} edits`);
console.log("");

assertSecrets();
if (!DRY) await flagsmith.init();

await poll();
log(`queued ${queue.length} qualifying edits`);

if (DRY) {
  // exercise the pipeline a few times, then stop -- no waiting three minutes
  for (let i = 0; i < 3; i++) await tick();
  log("dry run complete: nothing was assigned, nothing was logged, no tokens spent");
  process.exit(0);
}

setInterval(poll, POLL_MS);

if (notify.enabled) {
  await notify.started(seen.size);
  setInterval(heartbeat, HEARTBEAT_MS);
  log(`phone alerts on: heartbeat every ${HEARTBEAT_MS / 60000} min`);
} else {
  log("phone alerts off (NTFY_TOPIC is blank in .env)");
}

// Catch up on anything left unresolved by a previous run before starting, so a
// restart never strands conversions.
async function reconcileSafely() {
  try { await reconcilePass(); }
  catch (e) { log("reconcile failed:", e.message, "- will retry next pass"); }
}
await reconcileSafely();
setInterval(reconcileSafely, RECONCILE_MS);

await tick();
setInterval(tick, TICK_MS);
