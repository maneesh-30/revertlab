// Power analysis on REAL data, before collecting any.
// Looks at edits already a few hours old, checks mw-reverted, and works out
// whether each arm can realistically clear 5 conversions by Saturday 18:00 IST.
const WIKI = "https://en.wikipedia.org/w/api.php";
const UA = "revertlab/0.1 (https://github.com/maneesh-30/revertlab)";

const wiki = async (params) => {
  const url = `${WIKI}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`;
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${params.list || params.prop}`);
  return r.json();
};

// Sample a window that is comfortably past the 60-minute revert window:
// from 6 hours ago back to 2 hours ago.
const now = Date.now();
const start = new Date(now - 2 * 3600 * 1000).toISOString();
const end = new Date(now - 6 * 3600 * 1000).toISOString();

let all = [];
let cont;
for (let page = 0; page < 6; page++) {
  const params = {
    action: "query", list: "recentchanges",
    rcprop: "ids|title|sizes|comment|timestamp",
    rclimit: "500", rcnamespace: "0", rctype: "edit", rcshow: "anon|!bot",
    rcstart: start, rcend: end, rcdir: "older",
  };
  if (cont) params.rccontinue = cont;
  const rc = await wiki(params);
  all = all.concat(rc.query.recentchanges);
  cont = rc.continue?.rccontinue;
  if (!cont) break;
}

const pop = all.filter((c) => !(c.comment || "").trim());
console.log("=".repeat(64));
console.log("POWER ANALYSIS on real edits, 2-6 hours old");
console.log("=".repeat(64));
console.log(`  anon non-bot article edits sampled   ${all.length}`);
console.log(`  our population (no edit summary)     ${pop.length}`);
if (pop.length < 30) { console.log("  too few to analyse; try a wider window"); process.exit(0); }

// batch the tag lookups, 50 revids at a time
const reverted = new Set();
for (let i = 0; i < pop.length; i += 50) {
  const batch = pop.slice(i, i + 50);
  const r = await wiki({
    action: "query", prop: "revisions",
    revids: batch.map((c) => c.revid).join("|"),
    rvprop: "ids|tags",
  });
  for (const page of r.query?.pages ?? []) {
    for (const rev of page.revisions ?? []) {
      if ((rev.tags ?? []).some((t) => t === "mw-reverted" || t === "mw-manual-revert")) {
        reverted.add(rev.revid);
      }
    }
  }
  process.stdout.write(`\r  checking mw-reverted tags...        ${Math.min(i + 50, pop.length)}/${pop.length}`);
}
console.log();

const isFlagged = (c) => {
  const d = c.newlen - c.oldlen;
  return d <= -500 || Math.abs(d) >= 1000;
};

const nRev = pop.filter((c) => reverted.has(c.revid)).length;
const flagged = pop.filter(isFlagged);
const flaggedRev = flagged.filter((c) => reverted.has(c.revid)).length;
const unflagged = pop.filter((c) => !isFlagged(c));
const unflaggedRev = unflagged.filter((c) => reverted.has(c.revid)).length;

const pctRev = (100 * nRev) / pop.length;
console.log("\n" + "=".repeat(64));
console.log("THE BASE RATE  (what the experiment is up against)");
console.log("=".repeat(64));
console.log(`  reverted at all                      ${nRev}/${pop.length}  = ${pctRev.toFixed(1)}%`);
console.log("  (ever-reverted as of now, so an UPPER bound on the 60-min rate)");

console.log("\n" + "=".repeat(64));
console.log("THE RULES ARM on this same real data");
console.log("=".repeat(64));
const flagPct = (100 * flagged.length) / pop.length;
console.log(`  flags                                ${flagged.length}/${pop.length}  = ${flagPct.toFixed(1)}%`);
console.log(`  of flagged, reverted                 ${flaggedRev}/${flagged.length}` +
  (flagged.length ? `  = ${((100 * flaggedRev) / flagged.length).toFixed(0)}%  <- precision` : ""));
console.log(`  of UNflagged, reverted               ${unflaggedRev}/${unflagged.length}` +
  (unflagged.length ? `  = ${((100 * unflaggedRev) / unflagged.length).toFixed(0)}%  <- what it misses` : ""));
console.log(`  catches                              ${nRev ? ((100 * flaggedRev) / nRev).toFixed(0) : 0}% of all reverts  <- recall`);

// projected conversions for the rules arm
const perArm = 552; // measured supply, 2.3 days, split two ways
const convRate = flaggedRev / pop.length; // P(flag AND revert)
const projected = convRate * perArm;
const falseRate = (flagged.length - flaggedRev) / pop.length;

console.log("\n" + "=".repeat(64));
console.log("PROJECTED CONVERSIONS BY SAT 18:00  (552 exposures/arm)");
console.log("=".repeat(64));
console.log(`  P(flag AND revert)                   ${(100 * convRate).toFixed(2)}%`);
console.log(`  rules arm primary conversions        ~${projected.toFixed(0)}`);
console.log(`  rules arm guardrail events           ~${(falseRate * perArm).toFixed(0)}`);
console.log(`  floor is 5 per arm                   ${projected >= 15 ? "SAFE" : projected >= 5 ? "TIGHT -- one bad night and it misses" : "WILL NOT CLEAR"}`);

console.log("\n" + "=".repeat(64));
console.log("WHAT A WIDER RULE WOULD DO  (same real data, no model calls)");
console.log("=".repeat(64));
console.log("  thresholds           flag%   precision   conv/arm");
for (const [del, abs] of [[-500, 1000], [-200, 500], [-100, 300], [-50, 150], [-1, 1]]) {
  const f = pop.filter((c) => { const d = c.newlen - c.oldlen; return d <= del || Math.abs(d) >= abs; });
  const fr = f.filter((c) => reverted.has(c.revid)).length;
  const conv = (fr / pop.length) * perArm;
  const prec = f.length ? (100 * fr) / f.length : 0;
  console.log(`  <=${String(del).padStart(5)} or >=${String(abs).padStart(5)}` +
    `   ${((100 * f.length) / pop.length).toFixed(0).padStart(4)}%` +
    `   ${prec.toFixed(0).padStart(8)}%` +
    `   ${conv.toFixed(0).padStart(8)}`);
}
console.log("\n  Widening raises conversions but lowers precision, which is");
console.log("  exactly the tradeoff the guardrail metric is there to police.");
