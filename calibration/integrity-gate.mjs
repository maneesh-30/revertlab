// The integrity gate.
//
// Six checks that try to prove this experiment is broken. It runs BEFORE any
// result is printed, and if a check fails it prints the failures and exits 1
// WITHOUT printing the tally. That ordering is the whole point: a check you run
// after seeing a result you like is a check you have already stopped reading.
//
//   node calibration/integrity-gate.mjs          the gate, then the tally
//   node calibration/integrity-gate.mjs --quiet  exit code only
//
// Standard library only. No install, no key, no network. Everything it reads is
// committed: data/edits.jsonl and data/flagsmith-evidence.json.
//
// HONEST LIMITATION, stated because it matters: this gate was written on the
// final day of collection, with the results already visible. A gate written
// before any data existed is stronger evidence than one written after, and
// anyone comparing this project against one that did so should weigh it that
// way. What it still buys is that the checks are mechanical and anyone can run
// them -- the numbers are no longer this author's word for it.
import { readFileSync } from "node:fs";

const QUIET = process.argv.includes("--quiet");
const LOG = new URL("../data/edits.jsonl", import.meta.url);
const EVIDENCE = new URL("../data/flagsmith-evidence.json", import.meta.url);

const HOUR = 3_600_000;
const ARMS = { rules: "control", model: "Variant_1" };    // ours -> Flagsmith's
const LABELS = { control: "rules", Variant_1: "model" };  // and back

// --- statistics, by hand, so there is nothing to install -------------------
function erf(x) {
  const s = Math.sign(x);
  x = Math.abs(x);
  const a = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];
  const p = 0.3275911;
  const t = 1 / (1 + p * x);
  const y = 1 - ((((a[4] * t + a[3]) * t + a[2]) * t + a[1]) * t + a[0]) * t * Math.exp(-x * x);
  return s * y;
}
const phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
const twoSided = (z) => 2 * (1 - phi(Math.abs(z)));

/** Two-proportion z test. Returns {z, p}, or null when a denominator is zero. */
function twoProp(x1, n1, x2, n2) {
  if (!n1 || !n2) return null;
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const pp = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(pp * (1 - pp) * (1 / n1 + 1 / n2));
  if (!se) return { z: 0, p: 1 };
  const z = (p1 - p2) / se;
  return { z, p: twoSided(z) };
}

// --- the data ---------------------------------------------------------------
const rows = readFileSync(LOG, "utf8").trim().split("\n").map((l, i) => {
  try {
    return JSON.parse(l);
  } catch {
    throw new Error("line " + (i + 1) + " of edits.jsonl is not JSON");
  }
});

let evidence = null;
try {
  evidence = JSON.parse(readFileSync(EVIDENCE, "utf8"));
} catch {
  /* checks 3 and 5 skip */
}
const expo = evidence?.sources?.experimentResults?.body?.exposures?.exposures;
const points = expo?.payload?.timeseries?.points ?? null;
const asOf = expo?.as_of ?? evidence?.asOf ?? null;

const results = [];
const add = (name, ok, headline, detail = []) =>
  results.push({ name, ok, headline, detail });

// ===========================================================================
// 1. assignment balance -- is the flag actually splitting 50/50?
//    A lopsided split (sample ratio mismatch) is the classic sign that
//    assignment is broken, and it invalidates every comparison downstream.
// ===========================================================================
{
  const n = {};
  for (const r of rows) n[r.arm] = (n[r.arm] ?? 0) + 1;
  const a = n.rules ?? 0;
  const b = n.model ?? 0;
  const tot = a + b;
  const z = tot ? (a - tot / 2) / Math.sqrt(tot * 0.25) : 0;
  const p = twoSided(z);
  add("assignment balance (50/50)", p >= 0.001,
    "rules " + a + " (" + (a / tot * 100).toFixed(1) + "%) | model " + b +
      " (" + (b / tot * 100).toFixed(1) + "%) | p=" + p.toFixed(3),
    ["z=" + z.toFixed(2) + " against an even split; fails below p=0.001"]);
}

// ===========================================================================
// 2. arm labels -- did every edit get a label this code recognises, and does
//    Flagsmith's label agree with the arm we actually ran? A silent fallback
//    here would route everything to the control strategy and turn this into an
//    A/A test while still looking like working code.
// ===========================================================================
{
  const bad = [];
  for (const r of rows) {
    if (!(r.arm in ARMS)) {
      bad.push("rev " + r.revid + ": unknown arm " + JSON.stringify(r.arm));
    } else if (!(r.flagsmithLabel in LABELS)) {
      bad.push("rev " + r.revid + ": unknown Flagsmith label " + JSON.stringify(r.flagsmithLabel));
    } else if (LABELS[r.flagsmithLabel] !== r.arm) {
      bad.push("rev " + r.revid + ": label " + r.flagsmithLabel + " but ran " + r.arm);
    } else if (r.flagsmithValue !== r.arm) {
      bad.push("rev " + r.revid + ": value " + JSON.stringify(r.flagsmithValue) + " but ran " + r.arm);
    }
  }
  add("arm labels agree with Flagsmith", bad.length === 0,
    bad.length
      ? bad.length + " rows disagree"
      : rows.length + " rows, 0 unknown labels, 0 arm/label disagreements",
    bad.slice(0, 5));
}

// ===========================================================================
// 3. our log against Flagsmith's own counts, hour by hour.
//    Two independent records of the same events. Compared over CLOSED hours
//    only, because the hour in progress is always mid-flight on one side.
//    The hour range is built from the clock, NOT from Flagsmith's points:
//    Flagsmith omits empty hours, so iterating its points alone would
//    silently skip any hour where only our log has rows.
// ===========================================================================
if (!points || !points.length) {
  add("log vs Flagsmith, hour by hour", null,
    "SKIPPED -- no data/flagsmith-evidence.json; run calibration/flagsmith-evidence.mjs first");
  add("exposure accounting (direction)", null,
    "SKIPPED -- needs the Flagsmith snapshot");
} else {
  const starts = points.map((p) => Date.parse(p.bucket)).sort((x, y) => x - y);
  const first = starts[0];
  const cutoff = Math.min(asOf ? Date.parse(asOf) : Date.now(), Date.now());
  const closedCut = Math.floor(cutoff / HOUR) * HOUR;

  const fsMap = new Map();
  for (const p of points) fsMap.set(Date.parse(p.bucket), p.new_identities ?? {});

  const mine = new Map();
  for (const r of rows) {
    const h = Math.floor(Date.parse(r.assignedAt) / HOUR) * HOUR;
    const m = mine.get(h) ?? { rules: 0, model: 0 };
    m[r.arm] = (m[r.arm] ?? 0) + 1;
    mine.set(h, m);
  }

  let exact = 0;
  let hours = 0;
  let worst = 0;
  const diffs = [];
  const fTot = { control: 0, Variant_1: 0 };
  const mTot = { rules: 0, model: 0 };

  for (let h = first; h < closedCut; h += HOUR) {
    const f = fsMap.get(h) ?? {};
    const m = mine.get(h) ?? { rules: 0, model: 0 };
    const fc = f.control ?? 0;
    const fv = f.Variant_1 ?? 0;
    const mr = m.rules ?? 0;
    const mm = m.model ?? 0;
    if (fc + fv === 0 && mr + mm === 0) continue;   // an hour in which nothing ran
    hours++;
    fTot.control += fc;
    fTot.Variant_1 += fv;
    mTot.rules += mr;
    mTot.model += mm;
    const dc = fc - mr;
    const dv = fv - mm;
    if (!dc && !dv) {
      exact++;
    } else {
      worst = Math.max(worst, Math.abs(dc), Math.abs(dv));
      diffs.push(new Date(h).toISOString().slice(0, 13) + "Z  Flagsmith " +
        fc + "/" + fv + "  log " + mr + "/" + mm);
    }
  }

  add("log vs Flagsmith, hour by hour", hours > 0 && worst <= 2,
    exact + "/" + hours + " closed hours match exactly | totals Flagsmith " +
      fTot.control + "/" + fTot.Variant_1 + " vs log " + mTot.rules + "/" + mTot.model,
    [...diffs.slice(0, 6),
     "worst single-hour difference " + worst + " (fails above 2)",
     "as of " + (asOf ?? "unknown") + "; the hour in progress is excluded"]);

  // =========================================================================
  // 5. the direction of the residual.
  //    The collector records the exposure, THEN runs the arm, THEN writes the
  //    row. Dying in between leaves an exposure with no row. It can never
  //    leave a row with no exposure. So Flagsmith may legitimately be ahead,
  //    and our log being ahead would mean rows we cannot account for.
  // =========================================================================
  const over = {
    rules: mTot.rules - fTot.control,
    model: mTot.model - fTot.Variant_1,
  };
  const ok5 = over.rules <= 0 && over.model <= 0;
  add("exposure accounting (direction)", ok5,
    ok5
      ? "residual " + (-over.rules) + "+" + (-over.model) + " of " +
        (fTot.control + fTot.Variant_1) + ", all Flagsmith-only (expected)"
      : "log is AHEAD of Flagsmith: rules +" + over.rules + ", model +" + over.model +
        " -- rows with no exposure behind them",
    ["a Flagsmith-only residual = the collector died between recording the",
     "exposure and writing the row; the reverse is impossible by construction,",
     "so it would indicate a real defect rather than a timing artefact"]);
}

// ===========================================================================
// 4. no double counting -- one Wikipedia revision must appear at most once.
//    Two collectors running at the same time is how this breaks, and it has
//    nearly happened on this project twice.
// ===========================================================================
{
  const seen = new Map();
  for (const r of rows) seen.set(r.revid, (seen.get(r.revid) ?? 0) + 1);
  const dupes = [...seen].filter((e) => e[1] > 1);
  add("no duplicate revisions", dupes.length === 0,
    dupes.length
      ? dupes.length + " revision ids appear more than once"
      : rows.length + " rows, " + seen.size + " distinct revision ids, 0 duplicates",
    dupes.slice(0, 5).map((e) => "rev " + e[0] + " appears " + e[1] + "x"));
}

// ===========================================================================
// 6. is the answer key independent of the arm?
//    Wikipedia does not know which arm we assigned, so the share of edits that
//    actually get reverted must be the same in both arms. If it is not, the
//    arms were not shown comparable edits and nothing downstream compares like
//    with like. This is the A/A check the design never had, run against the
//    ground truth rather than against a synthetic arm.
// ===========================================================================
{
  const g = { rules: { n: 0, rev: 0 }, model: { n: 0, rev: 0 } };
  for (const r of rows) {
    if (r.error || r.outcome === undefined || r.outcome === "unknown") continue;
    if (!(r.arm in g)) continue;
    g[r.arm].n++;
    if (r.outcome === "reverted") g[r.arm].rev++;
  }
  const t = twoProp(g.rules.rev, g.rules.n, g.model.rev, g.model.n);
  const pc = (x) => (x.n ? (x.rev / x.n * 100).toFixed(1) + "%" : "n/a");
  add("answer key independent of arm (A/A)", t ? t.p >= 0.01 : null,
    t
      ? "reverted: rules " + g.rules.rev + "/" + g.rules.n + " (" + pc(g.rules) +
        ") | model " + g.model.rev + "/" + g.model.n + " (" + pc(g.model) +
        ") | p=" + t.p.toFixed(3)
      : "SKIPPED -- not enough graded rows yet",
    t
      ? ["z=" + t.z.toFixed(2) + "; fails below p=0.01",
         "Wikipedia cannot see the assignment, so these rates must agree"]
      : []);
}

// ===========================================================================
// report
// ===========================================================================
const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.ok === null);
const W = 36;

if (!QUIET) {
  console.log("");
  console.log("  revertlab integrity gate");
  console.log("  " + "-".repeat(74));
  for (const r of results) {
    const tag = r.ok === null ? "SKIP" : r.ok ? "PASS" : "FAIL";
    console.log("  " + tag + "  " + r.name.padEnd(W) + " " + r.headline);
    for (const d of r.detail) console.log("        " + " ".repeat(W) + " " + d);
  }
  console.log("  " + "-".repeat(74));
}

if (failed.length) {
  if (!QUIET) {
    console.log("  GATE FAILED -- " + failed.length + " check(s) failed. Results are NOT printed.");
    console.log("");
    console.log("  Fix or explain the failure before reading any result. A failing gate");
    console.log("  means the numbers it guards cannot be interpreted -- not that they");
    console.log("  are merely suspect.");
    console.log("");
  }
  process.exit(1);
}

if (!QUIET) {
  console.log("  GATE PASSED -- results may be read" +
    (skipped.length ? "  (" + skipped.length + " check(s) skipped)" : ""));
  console.log("");

  // Only now, and deliberately only now.
  //
  // Printing the tally is REPORTING, not checking, so it must never change the
  // exit code: a reader who gets exit 1 has to be able to conclude "a check
  // failed" and nothing else. An earlier version let a failure in here exit 1
  // on a passing gate, which would have been a lie in the one direction that
  // matters.
  try {
    const { tally } = await import("../src/store.mjs");
    const t = tally();
    console.log("  " + "arm".padEnd(8) + "exposures  flagged  caught_revert  false_alarm  pending");
    for (const a of ["rules", "model"]) {
      const x = t.arms[a];
      if (!x) continue;
      console.log("  " + a.padEnd(8) +
        String(x.exposures).padStart(9) +
        String(x.flagged).padStart(9) +
        String(x.caught_revert).padStart(15) +
        String(x.false_alarm).padStart(13) +
        String(x.pending).padStart(9));
    }
    console.log("");
    console.log("  primary    caught_revert, higher is better  -> decides");
    console.log("  guardrail  false_alarm,   lower is better   -> vetoes");
    console.log("");
  } catch (e) {
    console.log("  (the gate passed; the tally could not be printed: " + e.message + ")");
    console.log("");
  }
}
