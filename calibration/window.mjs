// Is a 60-minute revert window the right call?
// For real reverted edits, find WHEN the revert happened and WHO did it.
// Decides two pre-registered things: the window, and the bot/human split.
const WIKI = "https://en.wikipedia.org/w/api.php";
const UA = "revertlab/0.1 (https://github.com/maneesh-30/revertlab)";
const REVERT_TAGS = new Set(["mw-undo", "mw-rollback", "mw-manual-revert"]);

const wiki = async (params) => {
  // URLSearchParams stringifies undefined as "undefined", which the API rejects
  const clean = Object.fromEntries(
    Object.entries({ format: "json", formatversion: "2", ...params })
      .filter(([, v]) => v !== undefined && v !== null && v !== ""),
  );
  const url = `${WIKI}?${new URLSearchParams(clean)}`;
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

// sample the same population, well past any plausible revert window
const now = Date.now();
let all = [];
let cont;
for (let p = 0; p < 4; p++) {
  const params = {
    action: "query", list: "recentchanges",
    rcprop: "ids|title|sizes|comment|timestamp",
    rclimit: "500", rcnamespace: "0", rctype: "edit", rcshow: "anon|!bot",
    rcstart: new Date(now - 6 * 3600 * 1000).toISOString(),
    rcend: new Date(now - 12 * 3600 * 1000).toISOString(),
    rcdir: "older",
  };
  if (cont) params.rccontinue = cont;
  const rc = await wiki(params);
  all = all.concat(rc.query.recentchanges);
  cont = rc.continue?.rccontinue;
  if (!cont) break;
}
const pop = all.filter((c) => !(c.comment || "").trim());

// which were reverted
const revertedIds = new Set();
for (let i = 0; i < pop.length; i += 50) {
  const batch = pop.slice(i, i + 50);
  const r = await wiki({
    action: "query", prop: "revisions",
    revids: batch.map((c) => c.revid).join("|"), rvprop: "ids|tags",
  });
  for (const page of r.query?.pages ?? []) {
    for (const rev of page.revisions ?? []) {
      if ((rev.tags ?? []).some((t) => t === "mw-reverted" || t === "mw-manual-revert")) {
        revertedIds.add(rev.revid);
      }
    }
  }
}
const revertedEdits = pop.filter((c) => revertedIds.has(c.revid));

console.log("=".repeat(64));
console.log("REVERT TIMING  (edits 6-12h old, so nothing is still pending)");
console.log("=".repeat(64));
console.log(`  population sampled                   ${pop.length}`);
console.log(`  reverted                             ${revertedEdits.length}  (${((100 * revertedEdits.length) / pop.length).toFixed(1)}%)`);

// for a sample, find the reverting revision: when, and by whom
const sample = revertedEdits.slice(0, 60);
const delays = [];
let byBot = 0, byHuman = 0, notFound = 0;

for (const [i, c] of sample.entries()) {
  try {
    const r = await wiki({
      action: "query", prop: "revisions",
      ...(c.pageid ? { pageids: String(c.pageid) } : { titles: c.title }),
      rvstartid: String(c.revid), rvdir: "newer", rvlimit: "12",
      rvprop: "ids|timestamp|tags|user|flags",
    });
    const page = (r.query?.pages ?? [])[0];
    const revs = page?.revisions ?? [];
    if (!revs.length) { notFound++; continue; }
    const reverter = revs.find((rv) => rv.revid !== c.revid &&
      (rv.tags ?? []).some((t) => REVERT_TAGS.has(t)));
    if (!reverter) { notFound++; continue; }
    const mins = (Date.parse(reverter.timestamp) - Date.parse(c.timestamp)) / 60000;
    if (mins >= 0) delays.push(mins);
    const u = (reverter.user || "").toLowerCase();
    if (u.includes("bot") || u.includes("cluebot")) byBot++; else byHuman++;
  } catch { notFound++; }
  process.stdout.write(`\r  tracing reverters...                 ${i + 1}/${sample.length}`);
}
console.log();

if (!delays.length) { console.log("  could not trace any reverters"); process.exit(0); }

delays.sort((a, b) => a - b);
const pctile = (p) => delays[Math.min(delays.length - 1, Math.floor((p / 100) * delays.length))];
const within = (m) => (100 * delays.filter((d) => d <= m).length) / delays.length;

console.log("\n" + "=".repeat(64));
console.log(`HOW LONG REVERTS TAKE  (n=${delays.length} traced)`);
console.log("=".repeat(64));
console.log(`  median                               ${pctile(50).toFixed(1)} min`);
console.log(`  75th percentile                      ${pctile(75).toFixed(1)} min`);
console.log(`  90th percentile                      ${pctile(90).toFixed(1)} min`);
console.log();
for (const m of [1, 5, 15, 30, 60, 120, 360]) {
  const bar = "#".repeat(Math.round(within(m) / 2.5));
  console.log(`  within ${String(m).padStart(3)} min   ${within(m).toFixed(0).padStart(3)}%  ${bar}`);
}

console.log("\n" + "=".repeat(64));
console.log("DOES THE 60-MINUTE WINDOW HOLD UP?");
console.log("=".repeat(64));
const cap = within(60);
console.log(`  share of reverts caught at 60 min     ${cap.toFixed(0)}%`);
console.log(`  effective revert rate for the metric  ${((revertedEdits.length / pop.length) * (cap / 100) * 100).toFixed(1)}%`);
console.log(`  verdict                               ${cap >= 85 ? "60 min is fine" : cap >= 70 ? "acceptable, note the loss" : "TOO SHORT -- widen it"}`);

console.log("\n" + "=".repeat(64));
console.log("WHO DOES THE REVERTING  (limitation 2 in the pre-reg)");
console.log("=".repeat(64));
const tot = byBot + byHuman;
console.log(`  bots                                 ${byBot}  (${tot ? ((100 * byBot) / tot).toFixed(0) : 0}%)`);
console.log(`  humans                               ${byHuman}  (${tot ? ((100 * byHuman) / tot).toFixed(0) : 0}%)`);
console.log(`  reverter not traceable               ${notFound}`);
console.log("\n  A high bot share would mean we are partly re-deriving an existing");
console.log("  bot's rules. The pre-reg already commits to reporting these apart.");
