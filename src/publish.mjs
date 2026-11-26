// Generate docs/index.html: the public results page.
//
//   npm run publish
//
// Fully rendered at generation time. No client JavaScript, no fetch, no build
// step, nothing to run -- so it works on GitHub Pages, and equally well opened
// straight off disk with file://. A judge with no Node and no keys can read
// the whole result.
//
// All arithmetic comes from src/analysis.mjs, the same module the Markdown
// report uses, so the page cannot quietly disagree with RESULTS.md.
import { writeFileSync, mkdirSync } from "node:fs";
import {
  loadRows, tallyArm, reverters, windowOpen, intakeAgeMs, pct,
  ARMS, SUSPICIOUS,
} from "./analysis.mjs";
import {
  ARM_CONTROL, ARM_TREATMENT, METRIC_PRIMARY, METRIC_GUARDRAIL,
  REVERT_WINDOW_MS, STOP_AT, MODEL, TICK_MS,
} from "./config.mjs";

const REPO = "https://github.com/maneesh-30/revertlab";
const FEED_ROWS = 40;
const FLOOR = 50;             // Flagsmith will not report below this per arm
const OUT_DIR = new URL("../docs/", import.meta.url);

const rows = loadRows();
const open = rows.filter(windowOpen);
const stale = rows.filter((r) => !windowOpen(r));
const ages = rows.map((r) => intakeAgeMs(r) / 60000);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const esc = (s) => String(s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const collecting = Date.now() < STOP_AT.getTime();
const errs = rows.filter((r) => r.error);
const modelExp = rows.filter((r) => r.arm === ARM_TREATMENT).length;
const errRate = modelExp ? errs.length / modelExp : 0;
const belowFloor = ARMS.filter((a) => tallyArm(rows, a).exposures < FLOOR);

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

/** One arm's headline card. */
function armCard(t, colour, blurb) {
  const n = (x) => (x == null ? "&mdash;" : pct(x, 0));
  return `<div class="arm" style="--c:${colour}">
  <h2>${esc(t.arm)}</h2>
  <p class="sub">${blurb}</p>
  <div class="bignums">
    <div class="big"><b>${n(t.precision)}</b><small>precision</small></div>
    <div class="big"><b>${n(t.recall)}</b><small>recall</small></div>
    <div class="big"><b>${n(t.flagRate)}</b><small>flag rate</small></div>
  </div>
  <div class="bar"><i style="width:${t.flagRate == null ? 0 : (t.flagRate * 100).toFixed(1)}%"></i></div>
  <div class="barlabel"><span>flagged ${t.flags}</span><span>of ${t.exposures} exposures</span></div>
  <dl>
    <div><dt>exposures</dt><dd>${t.exposures}${t.exposures < FLOOR ? ` <em>below the ${FLOOR} floor</em>` : ""}</dd></div>
    <div><dt><code>${METRIC_PRIMARY}</code></dt><dd class="good">${t.caught}</dd></div>
    <div><dt><code>${METRIC_GUARDRAIL}</code></dt><dd class="bad">${t.falseAlarm}</dd></div>
    <div><dt>missed reverts</dt><dd>${t.missed}</dd></div>
    <div><dt>correctly quiet</dt><dd>${t.quiet}</dd></div>
    <div><dt>awaiting the answer</dt><dd>${t.pending}</dd></div>
    <div><dt>failed calls</dt><dd${t.errors ? ' class="warn"' : ""}>${t.errors}</dd></div>
  </dl>
</div>`;
}

/** One outcome table, used twice: all edits, then window-still-open. */
function outcomeTable(subset, heading, note) {
  const body = ARMS.map((a) => {
    const t = tallyArm(subset, a);
    return `<tr><th>${esc(a)}</th><td>${t.exposures}</td><td>${t.resolved}</td>
      <td>${t.flags}</td><td class="good">${t.caught}</td><td class="bad">${t.falseAlarm}</td>
      <td>${t.missed}</td><td>${t.quiet}</td><td>${t.errors}</td>
      <td><b>${pct(t.precision)}</b></td><td><b>${pct(t.recall)}</b></td><td>${pct(t.flagRate)}</td></tr>`;
  }).join("\n");
  const chance = ARMS.map((a) => {
    const t = tallyArm(subset, a);
    return `<tr><th>${esc(a)}</th><td>${pct(t.baseRate)}</td><td>${pct(t.precision)}</td>
      <td>${pct(t.baseRate)}</td><td><b>${t.lift == null ? "n/a" : t.lift.toFixed(2) + "&times;"}</b></td></tr>`;
  }).join("\n");
  return `<h3>${heading}</h3>
<p class="note-p">${note}</p>
<div class="scroll"><table>
<thead><tr><th></th><th>exp</th><th>resolved</th><th>flags</th>
<th><code>caught</code></th><th><code>false alarm</code></th><th>missed</th><th>quiet</th><th>err</th>
<th>precision</th><th>recall</th><th>flag rate</th></tr></thead>
<tbody>${body}</tbody></table></div>
<p class="note-p"><b>Against chance</b> &mdash; post-hoc, <b>not pre-registered</b>, descriptive only.
A coin flagging at the same rate would score each arm's own base revert rate.</p>
<div class="scroll"><table class="narrow">
<thead><tr><th></th><th>base revert rate</th><th>precision</th><th>chance would give</th><th>ratio</th></tr></thead>
<tbody>${chance}</tbody></table></div>`;
}

/** The feed: most recent edits, each linking to the real diff. */
function feed() {
  return rows.slice(-FEED_ROWS).reverse().map((r) => {
    const flagged = r.verdict === SUSPICIOUS;
    let out = '<span class="dimmed">awaiting</span>', cls = "";
    if (r.error) { out = '<span class="warn">call failed</span>'; cls = "err"; }
    else if (r.outcome === "reverted") {
      out = flagged ? '<span class="good">&#10003; caught</span>' : '<span class="bad">&#10007; missed</span>';
    } else if (r.outcome === "not_reverted") {
      out = flagged ? '<span class="bad">&#10007; false alarm</span>' : '<span class="dimmed">&middot; quiet</span>';
    }
    const ageMin = Math.round(intakeAgeMs(r) / 60000);
    const late = intakeAgeMs(r) >= REVERT_WINDOW_MS;
    return `<tr class="${cls}">
  <td class="t">${esc(r.assignedAt.slice(11, 16))}</td>
  <td><span class="pill ${r.arm === ARM_TREATMENT ? "m" : "r"}">${esc(r.arm)}</span></td>
  <td class="ti"><a href="https://en.wikipedia.org/w/index.php?diff=${r.revid}" target="_blank" rel="noopener">${esc(r.title)}</a></td>
  <td class="num">${r.delta > 0 ? "+" : ""}${r.delta}</td>
  <td class="num${late ? " warn" : ""}">${ageMin}m</td>
  <td>${flagged ? '<b class="bad">suspicious</b>' : '<span class="dimmed">fine</span>'}</td>
  <td>${out}</td>
</tr>`;
  }).join("\n");
}

const by = reverters(rows);
const revTotal = Object.values(by).reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------------------
const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>revertlab &mdash; results</title>
<meta name="description" content="An A/B test whose answer key comes from Wikipedia, an hour late. Does a language model predict reverted edits better than a byte-count rule?">
<style>
:root{
  --bg:#0b0e14; --panel:#131822; --panel2:#0f141c; --line:#232c3b;
  --fg:#e6edf3; --dim:#8b98a9; --faint:#5b6675;
  --good:#3fb950; --bad:#f85149; --warn:#d29922;
  --rules:#58a6ff; --model:#a371f7;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--fg);
  font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
  -webkit-font-smoothing:antialiased}
.wrap{max-width:1080px;margin:0 auto;padding:48px 16px 80px}
a{color:var(--rules)}
h1{font:700 30px/1.2 inherit;margin:0 0 6px;letter-spacing:-.02em}
h1 em{font-style:normal;color:var(--faint);font-weight:400}
.tagline{color:var(--dim);font-size:17px;margin:0 0 20px;max-width:64ch}
h2.sec{font:700 20px/1.3 inherit;margin:52px 0 6px;letter-spacing:-.01em}
h3{font:600 12px/1 var(--mono);text-transform:uppercase;letter-spacing:.1em;
  color:var(--dim);margin:34px 0 10px}
p{margin:0 0 14px}
.note-p{color:var(--dim);font-size:13.5px;margin:0 0 12px;max-width:78ch}
code{font:.88em var(--mono);background:var(--panel2);border:1px solid var(--line);
  border-radius:4px;padding:1px 5px}
.badges{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 26px;align-items:center}
.badge{font:12px/1 var(--mono);padding:6px 11px;border-radius:99px;
  border:1px solid var(--line);background:var(--panel);color:var(--dim)}
.badge.live{color:var(--good);border-color:#1d4429}
.badge.done{color:var(--rules)}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:20px 22px}
.callout{border-left:3px solid var(--warn);background:var(--panel);
  border-radius:0 10px 10px 0;padding:16px 20px;margin:0 0 20px}
.callout b{color:var(--warn)}
.arms{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:18px 0 0}
.arm{background:var(--panel);border:1px solid var(--line);border-radius:12px;
  padding:20px 22px 18px;position:relative;overflow:hidden}
.arm::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:var(--c)}
.arm h2{margin:0 0 3px;font:700 18px/1 var(--mono);color:var(--c)}
.arm .sub{color:var(--faint);font:12px/1.5 var(--mono);margin:0 0 18px}
.bignums{display:flex;gap:22px;margin:0 0 14px}
.big b{display:block;font:700 28px/1 var(--mono);letter-spacing:-.02em}
.big small{color:var(--dim);font-size:11px;text-transform:uppercase;letter-spacing:.07em}
.bar{height:6px;border-radius:3px;background:var(--panel2);overflow:hidden;
  border:1px solid var(--line);margin:0 0 6px}
.bar i{display:block;height:100%;background:var(--c)}
.barlabel{font:11.5px/1 var(--mono);color:var(--faint);display:flex;
  justify-content:space-between;margin:0 0 16px}
dl{margin:0;font:12.5px/1 var(--mono);border-top:1px solid var(--line)}
dl>div{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line)}
dl>div:last-child{border-bottom:0}
dt{color:var(--dim)} dd{margin:0;font-weight:600}
dd em{font-style:normal;color:var(--warn);font-weight:400;font-size:11px}
.good{color:var(--good)} .bad{color:var(--bad)} .warn{color:var(--warn)}
.dimmed{color:var(--faint)}
.scroll{overflow-x:auto;margin:0 0 18px}
table{border-collapse:collapse;width:100%;font:12.5px/1.4 var(--mono);min-width:620px}
table.narrow{min-width:420px}
th,td{text-align:right;padding:9px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
thead th{color:var(--faint);font-weight:500;font-size:11px;text-transform:uppercase;
  letter-spacing:.05em;border-bottom:1px solid var(--line)}
tbody th{text-align:left;color:var(--fg);font-weight:600}
thead th:first-child,tbody th{text-align:left}
td code,th code{background:none;border:0;padding:0;font-size:11px}
.feed table{min-width:720px}
.feed thead th:nth-child(3){text-align:left}
.feed td.t{color:var(--faint);text-align:left}
.feed td.ti{text-align:left;max-width:280px;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;font-family:inherit;font-size:13px}
.feed td.num{color:var(--dim)}
.feed tr.err{background:#1a1410}
.pill{font:11px/1 var(--mono);padding:4px 8px;border-radius:99px;display:inline-block}
.pill.r{color:var(--rules);background:#0d2742} .pill.m{color:var(--model);background:#241a38}
.kv{display:grid;grid-template-columns:auto 1fr;gap:0 22px;font:13px/1.9 var(--mono);margin:0}
.kv dt{color:var(--dim)} .kv dd{margin:0}
.foot{margin-top:56px;padding-top:22px;border-top:1px solid var(--line);
  color:var(--faint);font-size:13px}
@media (max-width:760px){
  .wrap{padding:30px 16px 60px} h1{font-size:25px} .arms{grid-template-columns:1fr}
  .bignums{gap:16px} .big b{font-size:24px}
}
</style>
</head><body><div class="wrap">

<h1>revertlab <em>&mdash; results</em></h1>
<p class="tagline">An A/B test whose answer key comes from Wikipedia, an hour late.
Does a language model predict which edits get reverted better than a byte-count rule does?</p>

<div class="badges">
  <span class="badge ${collecting ? "live" : "done"}">${collecting ? "collecting" : "collection closed"}</span>
  <span class="badge">${rows.length} edits</span>
  <span class="badge">generated ${new Date().toISOString().slice(0, 16).replace("T", " ")}Z</span>
  <span class="badge">Toggle Wars &middot; Track 01</span>
</div>

<div class="callout">
  <b>${collecting ? "Provisional. Nothing here is a result yet." : "Read the caveats below."}</b><br>
  ${collecting ? `Collection runs until <b>${STOP_AT.toISOString().slice(0, 16).replace("T", " ")}Z</b>
  (2026-11-28 18:00 IST), fixed in advance so it cannot be stopped the moment the
  numbers look pleasing.` : "Collection is closed at the pre-registered stop time."}
  ${belowFloor.length ? `<b>${belowFloor.join(" and ")}</b> ${belowFloor.length > 1 ? "are" : "is"} still
  below Flagsmith's ${FLOOR}-identity reporting floor.` : `Both arms are past Flagsmith's ${FLOOR}-identity reporting floor.`}
  The winner is decided by <b>Flagsmith's Bayesian engine</b>, not by this page &mdash;
  nothing here computes a win probability.
</div>

<h2 class="sec">The question</h2>
<p>Most teams cannot answer <em>&ldquo;we added an AI step &mdash; is it earning its keep over the
cheap heuristic it replaced?&rdquo;</em> Not because running two code paths is hard, but because
nobody has the right answers to score against.</p>
<p>Wikipedia has them and gives them away. Every edit either gets reverted or it does not,
the API says which, and the verdict arrives about an hour late. That delay is the point:
it is the shape of a real conversion funnel, where what you care about happens long after
what you measured.</p>

<h2 class="sec">The hypothesis, committed before any data existed</h2>
<p><b>The model will catch more reverted edits than the rule, at the cost of more false alarms.</b></p>
<div class="panel"><dl class="kv">
  <dt>pre-registration committed</dt><dd><a href="${REPO}/commit/415d5f0">415d5f0</a> &middot; 2026-11-26 00:52 IST</dd>
  <dt>first exposure recorded</dt><dd>2026-11-26 13:51 IST</dd>
  <dt>gap</dt><dd><b>12 h 59 min</b></dd>
</dl></div>
<p class="note-p" style="margin-top:12px">The hypothesis could not have been chosen to fit the
result, because the result did not exist yet. Every later change to that document is an
appended, dated amendment &mdash; including one written <em>after</em> data existed.
See <a href="${REPO}/blob/main/PREREGISTRATION.md">PREREGISTRATION.md</a>.</p>

<h2 class="sec">The two arms</h2>
<div class="arms">
${armCard(tallyArm(rows, ARM_CONTROL), "var(--rules)",
  "Flagsmith <code>control</code> &middot; byte-count rule &middot; no model call")}
${armCard(tallyArm(rows, ARM_TREATMENT), "var(--model)",
  `Flagsmith <code>Variant_1</code> &middot; ${esc(MODEL)} via Groq`)}
</div>
<p class="note-p" style="margin-top:16px"><b>rules</b> flags an edit if the net byte change is
at most &minus;500, or the absolute change at least 1000. <b>model</b> sends the title, byte
change and extracted diff to a frozen prompt and reads back <code>SUSPICIOUS</code> or
<code>FINE</code>. Both emit the same binary label, so they are directly comparable.
One edit enters every ${TICK_MS / 60000} minutes; the rest of the stream is discarded.</p>

<h2 class="sec">Outcomes</h2>
<p class="note-p">Four mutually exclusive outcomes per edit, plus failed calls, which are
counted and then excluded from every rate: a failed call is an exposure that could never
convert.</p>

${outcomeTable(rows, "All edits",
  `Every row, including the ${stale.length} assigned after their revert window had already
   closed. No row is excluded and no exposure withdrawn &mdash; a pre-registration that lets
   you drop inconvenient data is worth nothing.`)}

${outcomeTable(open, "Window still open at assignment",
  `Only the ${open.length} rows that were genuine predictions, assigned while the
   ${REVERT_WINDOW_MS / 60000}-minute window was still open. This is the sample the
   pre-registration intended.`)}

<h2 class="sec">Why both tables</h2>
<p>A defect in the intake queue let a backlog build, so some edits were assigned
<em>after</em> their revert window had closed. Those rows are not predictions; they are
judgements of edits that had already settled. The pre-registration had always said the
backlog should be discarded, so this was a bug against the sealed document rather than a
design change.</p>
<div class="panel"><dl class="kv">
  <dt>rows</dt><dd>${rows.length}</dd>
  <dt>window still open</dt><dd class="good">${open.length} (${pct(open.length / rows.length, 1)})</dd>
  <dt>window already closed</dt><dd class="warn">${stale.length} (${pct(stale.length / rows.length, 1)})</dd>
  <dt>intake age min / mean / max</dt><dd>${Math.min(...ages).toFixed(1)} / ${mean(ages).toFixed(1)} / <b>${Math.max(...ages).toFixed(1)} min</b></dd>
</dl></div>
<p class="note-p" style="margin-top:12px">Two things were checked rather than assumed:
<b>no information leaked</b> &mdash; the evidence comes from <code>action=compare</code> of a
revision against its parent, which is immutable and carries no trace of a later revert, so
a stale edit looks exactly like a fresh one &mdash; and <b>neither arm was favoured</b>, the
stale rows having split almost evenly. Every row carries both <code>editedAt</code> and
<code>assignedAt</code>, so you can redo this split yourself from
<a href="${REPO}/blob/main/data/edits.jsonl">the raw log</a> without trusting us.</p>

<h2 class="sec">Who did the reverting</h2>
<p class="note-p">Pre-registered limitation: anti-vandalism bots act within seconds, so for
blatant cases an arm may be re-deriving an existing bot's rules rather than finding
anything. Counted separately for that reason.</p>
<div class="scroll"><table class="narrow">
<thead><tr><th>reverted by</th><th>count</th><th>share</th></tr></thead>
<tbody>${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([k, n]) =>
  `<tr><th>${esc(k)}</th><td>${n}</td><td>${pct(n / revTotal)}</td></tr>`).join("\n")}</tbody></table></div>

<h2 class="sec">Failed model calls</h2>
<p class="note-p">Pre-registered void condition: above <b>5%</b> of the model arm's exposures
the run is reported as compromised, because a failed call biases that arm downward.</p>
<div class="panel"><dl class="kv">
  <dt>failed</dt><dd><b class="${errRate > 0.05 ? "bad" : "good"}">${errs.length} of ${modelExp} = ${pct(errRate)}</b></dd>
  <dt>threshold</dt><dd>5%</dd>
  <dt>status</dt><dd>${errRate > 0.05 ? '<b class="bad">above threshold &mdash; run compromised</b>' : "below threshold"}</dd>
</dl></div>
${errs.length ? `<p class="note-p" style="margin-top:12px">${errs.map((r) =>
  `<code>${esc(r.assignedAt.slice(0, 16))}Z</code> rev ${r.revid} &mdash; ${esc(r.error)}`).join("<br>")}</p>` : ""}

<h2 class="sec">The last ${Math.min(FEED_ROWS, rows.length)} edits</h2>
<p class="note-p">Every title links to the real diff on Wikipedia, so you can check any row
yourself. <b>age</b> is how stale the edit was when it was assigned; amber means its revert
window had already closed.</p>
<div class="scroll feed"><table>
<thead><tr><th>assigned</th><th>arm</th><th>article</th><th>bytes</th><th>age</th><th>call</th><th>outcome</th></tr></thead>
<tbody>${feed()}</tbody></table></div>

<h2 class="sec">What this does not show</h2>
<ol class="note-p" style="font-size:14px;padding-left:22px">
  <li><b>Reverted is not vandalism.</b> Good-faith mistakes and content disputes get reverted
      too. We predict &ldquo;will this be reverted&rdquo; and claim nothing more. The oracle is noisy.</li>
  <li><b>A filtered slice.</b> Anonymous, non-bot, article-space edits with no edit summary.
      That raises the revert rate enough to conclude in three days, and means
      <b>no result here generalises to all of Wikipedia.</b></li>
  <li><b>One model, one prompt.</b> The hypothesis is about this configuration, not about
      language models in general.</li>
  <li><b>Three days.</b> Short runs find large effects and miss small ones. Inconclusive
      means &ldquo;we could not tell&rdquo;, not &ldquo;no difference exists&rdquo;.</li>
</ol>

<div class="foot">
  Generated by <code>src/publish.mjs</code> from
  <a href="${REPO}/blob/main/data/edits.jsonl">data/edits.jsonl</a>, using the same
  arithmetic as the Markdown report &mdash; one module, so the two cannot disagree.
  No client-side JavaScript; nothing on this page is computed in your browser.<br><br>
  <a href="${REPO}">Source</a> &middot;
  <a href="${REPO}/blob/main/PREREGISTRATION.md">Pre-registration</a> &middot;
  <a href="${REPO}/blob/main/CALIBRATION.md">Calibration</a> &middot;
  <a href="${REPO}/blob/main/README.md">README</a>
</div>

</div></body></html>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(new URL("index.html", OUT_DIR), html);
// Tell GitHub Pages not to run Jekyll over this. Without it, Jekyll ignores
// any file or directory beginning with an underscore and can rewrite output.
writeFileSync(new URL(".nojekyll", OUT_DIR), "");
console.log(`docs/index.html  ${rows.length} rows  ${(html.length / 1024).toFixed(1)} KB`);
console.log(`open file:///${new URL("index.html", OUT_DIR).pathname.replace(/^\//, "")}`);
