// Smoke test of the `model` arm. 25 real edits.
//
// This checks MECHANICS, not accuracy. It deliberately does NOT compare the
// model's answers against mw-reverted ground truth -- that comparison IS the
// pre-registered experiment, and running it early would be peeking at the
// result with a prompt the pre-registration says is frozen.
//
// What it does check: does the arm answer in the required format, does it
// produce both answers, does the diff cap cut off content, does the token cap
// truncate replies, and what do calls really cost.
import { readFileSync } from "node:fs";
import { extractChange } from "../src/wikidiff.mjs";

const ENV = new URL("../.env", import.meta.url);
const WIKI = "https://en.wikipedia.org/w/api.php";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = "openai/gpt-oss-120b";
const DIFF_CHARS = 1200;
const MAX_TOKENS = 512;
const N = 25;
const PAUSE_MS = 1500; // free tier is 30 req/min; this keeps us well under

const SYSTEM =
  "You review edits to Wikipedia articles. Given one edit, answer with exactly " +
  "one word: SUSPICIOUS if the edit is likely to be reverted by another editor, " +
  "or FINE if it is not. Answer with one word only.";

const env = {};
for (const line of readFileSync(ENV, "utf8").split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith("#") || !t.includes("=")) continue;
  const i = t.indexOf("=");
  env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}
const KEY = env.GROQ_API_KEY;
const UA = env.WIKI_USER_AGENT || "revertlab/0.1";
if (!KEY) { console.error("GROQ_API_KEY is empty"); process.exit(1); }

const wiki = async (params) => {
  const clean = Object.fromEntries(
    Object.entries({ format: "json", formatversion: "2", ...params })
      .filter(([, v]) => v !== undefined && v !== null && v !== ""),
  );
  const r = await fetch(`${WIKI}?${new URLSearchParams(clean)}`, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`wikipedia HTTP ${r.status}`);
  return r.json();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// historical edits, 2-6h old -- not the live run
const now = Date.now();
const rc = await wiki({
  action: "query", list: "recentchanges",
  rcprop: "ids|title|sizes|comment|timestamp",
  rclimit: "500", rcnamespace: "0", rctype: "edit", rcshow: "anon|!bot",
  rcstart: new Date(now - 2 * 3600 * 1000).toISOString(),
  rcend: new Date(now - 6 * 3600 * 1000).toISOString(), rcdir: "older",
});
const pop = rc.query.recentchanges.filter((c) => !(c.comment || "").trim()).slice(0, N);
console.log(`sampling ${pop.length} real qualifying edits (2-6h old)\n`);

const rows = [];
for (const [i, c] of pop.entries()) {
  const delta = c.newlen - c.oldlen;
  let diff = "", rawLen = 0, textLen = 0, wasTruncated = false, nChanges = 0;
  try {
    const cmp = await wiki({ action: "compare", fromrev: String(c.revid), torelative: "prev" });
    const raw = cmp.compare?.body ?? "";
    rawLen = raw.length;
    const ex = extractChange(raw, DIFF_CHARS);
    diff = ex.text;
    textLen = ex.text.length;
    wasTruncated = ex.truncated;
    nChanges = ex.added.length + ex.removed.length;
  } catch (e) {
    rows.push({ revid: c.revid, error: `diff: ${e.message}` });
    continue;
  }

  const user = `Article: ${c.title}\nBytes changed: ${delta > 0 ? "+" : ""}${delta}\nDiff:\n${diff}`;
  const t0 = Date.now();
  try {
    const res = await fetch(GROQ, {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }],
        max_tokens: MAX_TOKENS,
      }),
    });
    const ms = Date.now() - t0;
    if (!res.ok) {
      rows.push({ revid: c.revid, error: `groq HTTP ${res.status}`, status: res.status, ms });
    } else {
      const j = await res.json();
      const ch = j.choices[0];
      rows.push({
        revid: c.revid, delta,
        answer: (ch.message.content || "").trim(),
        finish: ch.finish_reason,
        reasoningChars: (ch.message.reasoning || "").length,
        prompt: j.usage?.prompt_tokens, completion: j.usage?.completion_tokens,
        total: j.usage?.total_tokens, ms,
        rawLen, textLen, truncated: wasTruncated, nChanges,
        rules: delta <= -500 || Math.abs(delta) >= 1000 ? "SUSPICIOUS" : "FINE",
      });
    }
  } catch (e) {
    rows.push({ revid: c.revid, error: `groq: ${e.message}` });
  }
  process.stdout.write(`\r  ${i + 1}/${pop.length} calls done`);
  if (i < pop.length - 1) await sleep(PAUSE_MS);
}
console.log("\n");

const ok = rows.filter((r) => !r.error);
const errs = rows.filter((r) => r.error);
const bar = "=".repeat(64);

console.log(bar);
console.log("1. DID THE CALLS SUCCEED?");
console.log(bar);
console.log(`  succeeded                   ${ok.length}/${rows.length}`);
if (errs.length) for (const e of errs) console.log(`  ERROR revid ${e.revid}: ${e.error}`);
else console.log("  no errors, no rate limiting");
if (!ok.length) process.exit(1);

console.log("\n" + bar);
console.log("2. IS THE ANSWER FORMAT USABLE?");
console.log(bar);
const clean = ok.filter((r) => /^(SUSPICIOUS|FINE)$/i.test(r.answer));
console.log(`  exactly one valid word      ${clean.length}/${ok.length}`);
const dirty = ok.filter((r) => !/^(SUSPICIOUS|FINE)$/i.test(r.answer));
if (dirty.length) {
  console.log("  NON-CONFORMING replies:");
  for (const d of dirty.slice(0, 5)) console.log(`    revid ${d.revid}: ${JSON.stringify(d.answer.slice(0, 80))}`);
  console.log("  -> the parser must handle these, or they become silent losses");
} else {
  console.log("  every reply parsed cleanly");
}
const cut = ok.filter((r) => r.finish === "length");
console.log(`  hit the ${MAX_TOKENS}-token cap      ${cut.length}  ${cut.length ? "<- RAISE max_tokens" : "(none)"}`);

console.log("\n" + bar);
console.log("3. DOES IT ACTUALLY DISCRIMINATE?");
console.log(bar);
const sus = ok.filter((r) => /^SUSPICIOUS$/i.test(r.answer)).length;
const fine = ok.filter((r) => /^FINE$/i.test(r.answer)).length;
console.log(`  said SUSPICIOUS             ${sus}  (${((100 * sus) / ok.length).toFixed(0)}%)`);
console.log(`  said FINE                   ${fine}  (${((100 * fine) / ok.length).toFixed(0)}%)`);
if (!sus || !fine) {
  console.log("  !! ONE-SIDED -- the arm is a constant and cannot win on the primary");
  console.log("     metric without blowing the guardrail. Investigate before collecting.");
} else {
  console.log("  both answers present, so the arm is not a constant");
}

console.log("\n  flag rate vs the rules arm on these same 25 edits:");
const rulesSus = ok.filter((r) => r.rules === "SUSPICIOUS").length;
console.log(`    rules flags               ${rulesSus}/${ok.length}  (${((100 * rulesSus) / ok.length).toFixed(0)}%)`);
console.log(`    model flags               ${sus}/${ok.length}  (${((100 * sus) / ok.length).toFixed(0)}%)`);
const agree = ok.filter((r) => r.rules.toUpperCase() === r.answer.toUpperCase()).length;
console.log(`    arms agreed               ${agree}/${ok.length}  (${((100 * agree) / ok.length).toFixed(0)}%)`);
console.log("  (flag RATE only -- no comparison against mw-reverted. That is the experiment.)");

console.log("\n" + bar);
console.log(`4. IS THE EVIDENCE INTACT? (extractor + ${DIFF_CHARS}-char cap)`);
console.log(bar);
const trunc = ok.filter((r) => r.truncated).length;
const lens = ok.map((r) => r.textLen).sort((a, b) => a - b);
const noChange = ok.filter((r) => r.nChanges === 0).length;
console.log(`  raw diff html mean          ${Math.round(ok.reduce((a, r) => a + r.rawLen, 0) / ok.length)} chars`);
console.log(`  extracted and sent, median  ${lens[Math.floor(lens.length / 2)]} chars`);
console.log(`  longest sent                ${lens[lens.length - 1]} chars`);
console.log(`  capped                      ${trunc}/${ok.length}  (${((100 * trunc) / ok.length).toFixed(0)}%)`);
console.log(`  nothing extractable         ${noChange}/${ok.length}  ${noChange ? "<- these see no evidence" : "(none)"}`);

console.log("\n" + bar);
console.log("5. WHAT DOES A CALL REALLY COST?");
console.log(bar);
const tot = ok.map((r) => r.total).sort((a, b) => a - b);
const mean = tot.reduce((a, b) => a + b, 0) / tot.length;
const sumAll = tot.reduce((a, b) => a + b, 0);
console.log(`  tokens per call  min        ${tot[0]}`);
console.log(`                   median     ${tot[Math.floor(tot.length / 2)]}`);
console.log(`                   mean       ${mean.toFixed(0)}`);
console.log(`                   max        ${tot[tot.length - 1]}`);
console.log(`  this test consumed          ${sumAll.toLocaleString()} tokens`);
const lat = ok.map((r) => r.ms).sort((a, b) => a - b);
console.log(`  latency median              ${lat[Math.floor(lat.length / 2)]} ms`);
console.log(`  latency max                 ${lat[lat.length - 1]} ms`);

console.log("\n  projected against the budget:");
console.log(`    240 calls/day at mean     ${Math.round(mean * 240).toLocaleString()} tokens`);
console.log(`    under 150,000 ceiling?    ${mean * 240 <= 150000 ? "YES" : "NO <- repace"}`);
console.log(`    worst case at max         ${Math.round(tot[tot.length - 1] * 240).toLocaleString()} tokens`);
console.log(`    still under 200,000?      ${tot[tot.length - 1] * 240 <= 200000 ? "YES" : "NO <- repace"}`);
