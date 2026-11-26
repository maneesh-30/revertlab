// One-shot probe: real Wikipedia edit -> real Groq call -> measured token cost.
// Prints no secrets.
import { readFileSync } from "node:fs";

const ENV = new URL("../.env", import.meta.url);
const WIKI = "https://en.wikipedia.org/w/api.php";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = "openai/gpt-oss-120b";
const DIFF_CHARS = 1000;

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
  const url = `${WIKI}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`;
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`wikipedia HTTP ${r.status}`);
  return r.json();
};

const bar = "=".repeat(62);

// ---- leg 1: real traffic through our actual population filter -------------
console.log(bar);
console.log("LEG 1  Wikipedia recent changes (anon, non-bot, article space)");
const rc = await wiki({
  action: "query", list: "recentchanges",
  rcprop: "ids|title|sizes|comment|user|timestamp|flags",
  rclimit: "50", rcnamespace: "0", rctype: "edit", rcshow: "anon|!bot",
});
const changes = rc.query.recentchanges;
console.log(`  anon article edits returned   ${changes.length}`);

const qualifying = changes.filter((c) => !(c.comment || "").trim());
const pct = (100 * qualifying.length) / changes.length;
console.log(`  of those, no edit summary     ${qualifying.length}  (${pct.toFixed(0)}%)  <- our population`);
if (!qualifying.length) { console.log("  none qualified in this batch - harmless, retry"); process.exit(0); }

const c = qualifying[0];
const delta = c.newlen - c.oldlen;
console.log(`\n  picked revid                  ${c.revid}`);
console.log(`  title                         ${c.title.slice(0, 48)}`);
console.log(`  byte change                   ${delta > 0 ? "+" : ""}${delta}`);
console.log(`  timestamp                     ${c.timestamp}`);

// what the rules arm would say about this same edit, for free
const rulesVerdict = delta <= -500 || Math.abs(delta) >= 1000 ? "SUSPICIOUS" : "FINE";
console.log(`  rules arm would say           ${rulesVerdict}`);

// ---- leg 2: the diff -----------------------------------------------------
console.log("\n" + bar);
console.log("LEG 2  fetch that edit's actual diff");
const cmp = await wiki({ action: "compare", fromrev: String(c.revid), torelative: "prev" });
const raw = cmp.compare?.body ?? "";
const text = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
console.log(`  diff html                     ${raw.length} chars`);
console.log(`  stripped to text              ${text.length} chars`);
const diff = text.slice(0, DIFF_CHARS);
console.log(`  truncated to                  ${diff.length} chars  (cap ${DIFF_CHARS})`);

// ---- leg 3: Groq ---------------------------------------------------------
console.log("\n" + bar);
console.log(`LEG 3  Groq call, model ${MODEL}`);
const user = `Article: ${c.title}\nBytes changed: ${delta > 0 ? "+" : ""}${delta}\nDiff:\n${diff}`;
const t0 = Date.now();
const res = await fetch(GROQ, {
  method: "POST",
  headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    model: MODEL,
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }],
    max_tokens: 512,
  }),
});
const ms = Date.now() - t0;
if (!res.ok) {
  console.log(`  HTTP ${res.status}`);
  console.log("  body:", (await res.text()).slice(0, 600));
  process.exit(1);
}
const j = await res.json();
const choice = j.choices[0];
const answer = (choice.message.content || "").trim();
const reasoning = choice.message.reasoning || "";
const u = j.usage || {};

console.log(`  HTTP                          ${res.status}  in ${ms} ms`);
console.log(`  model arm said                ${JSON.stringify(answer.slice(0, 40))}`);
console.log(`  finish_reason                 ${choice.finish_reason}`);
if (reasoning) console.log(`  reasoning returned            ${reasoning.length} chars (billed as output)`);

console.log("\n  MEASURED TOKEN COST");
console.log(`    prompt                      ${u.prompt_tokens}`);
console.log(`    completion                  ${u.completion_tokens}`);
console.log(`    total                       ${u.total_tokens}`);

// ---- budget check against the pre-registration --------------------------
const total = u.total_tokens || 0;
if (total) {
  console.log("\n" + bar);
  console.log("BUDGET CHECK  (pre-reg: ~400 tok/call, 240 calls/day, 150,000 ceiling)");
  console.log(`    measured per call           ${total}`);
  console.log(`    vs the 400 estimate         ${(total / 400).toFixed(1)}x`);
  const daily = total * 240;
  console.log(`    240 calls/day would be      ${daily.toLocaleString()} tokens`);
  console.log(`    under 150,000 ceiling?      ${daily <= 150000 ? "YES" : "NO  <- repace"}`);
  console.log(`    under 200,000 hard limit?   ${daily <= 200000 ? "YES" : "NO  <- repace"}`);
  const safeCalls = Math.floor(150000 / total);
  const minPerEdit = (24 * 60) / (safeCalls * 2);
  console.log(`\n    calls inside ceiling        ${safeCalls}`);
  console.log(`    implies 1 edit per          ${minPerEdit.toFixed(1)} min  (pre-reg says 3.0)`);
  console.log(`    3-minute pacing safe?       ${minPerEdit <= 3.0 ? "YES" : "NO  <- slow down"}`);
}
