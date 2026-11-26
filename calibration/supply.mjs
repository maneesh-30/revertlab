// How fast do edits matching our population filter actually arrive?
// If supply is slower than our 3-minute intake, the pacing is fiction.
const WIKI = "https://en.wikipedia.org/w/api.php";
const UA = "revertlab/0.1 (https://github.com/maneesh-30/revertlab)";

const wiki = async (params) => {
  const url = `${WIKI}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`;
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

const rc = await wiki({
  action: "query", list: "recentchanges",
  rcprop: "ids|title|sizes|comment|user|timestamp",
  rclimit: "500", rcnamespace: "0", rctype: "edit", rcshow: "anon|!bot",
});
const all = rc.query.recentchanges;
const times = all.map((c) => Date.parse(c.timestamp));
const spanMin = (Math.max(...times) - Math.min(...times)) / 60000;

const noSummary = all.filter((c) => !(c.comment || "").trim());

console.log("=".repeat(62));
console.log("SUPPLY of edits matching our population filter");
console.log("=".repeat(62));
console.log(`  window sampled                ${spanMin.toFixed(1)} min`);
console.log(`  anon non-bot article edits    ${all.length}`);
console.log(`  anon rate                     ${(all.length / spanMin).toFixed(1)} /min`);
console.log();
console.log(`  of those, NO edit summary     ${noSummary.length}  (${((100 * noSummary.length) / all.length).toFixed(0)}%)`);
const qpm = noSummary.length / spanMin;
console.log(`  qualifying rate               ${qpm.toFixed(2)} /min  =  one every ${(1 / qpm).toFixed(1)} min`);

console.log("\n" + "=".repeat(62));
console.log("CAN WE SUSTAIN 1 EDIT PER 3 MINUTES?");
console.log("=".repeat(62));
const need = 1 / 3;
console.log(`  we want                       ${need.toFixed(2)} /min`);
console.log(`  supply offers                 ${qpm.toFixed(2)} /min`);
const headroom = qpm / need;
console.log(`  headroom                      ${headroom.toFixed(1)}x`);
console.log(`  verdict                       ${headroom >= 1.5 ? "FINE" : headroom >= 1.0 ? "TIGHT - no margin" : "TOO THIN - widen the filter"}`);

const perDay = Math.min(qpm, need) * 60 * 24;
console.log(`\n  realistic edits per day       ${Math.round(perDay)}`);
console.log(`  per arm per day               ${Math.round(perDay / 2)}`);
console.log(`  by Sat 18:00 (~2.3 days)      ${Math.round(perDay * 2.3)} total, ${Math.round((perDay * 2.3) / 2)} per arm`);
console.log(`  exposure floor is 50/arm      ${(perDay * 2.3) / 2 >= 50 ? "cleared easily" : "AT RISK"}`);

// what fraction would each arm flag? decides whether conversions can accrue
const flagged = all.filter((c) => {
  const d = c.newlen - c.oldlen;
  return d <= -500 || Math.abs(d) >= 1000;
});
console.log("\n" + "=".repeat(62));
console.log("WILL CONVERSIONS ACCRUE? (rules arm flag rate)");
console.log("=".repeat(62));
console.log(`  rules arm flags               ${((100 * flagged.length) / all.length).toFixed(0)}% of anon edits`);
console.log("  conversions need flagged AND reverted, so a very low flag");
console.log("  rate would starve the primary metric. Watch this one.");
