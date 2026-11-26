// Phone alerts via ntfy.sh.
//
// Two jobs: tell you how it is going every 30 minutes, and shout if it stops.
//
// The heartbeat matters more than it looks. If the collector is killed hard --
// window closed, Windows reboot, power cut -- no death alert can fire, because
// nothing is left running to send it. So SILENCE is the real alarm: no ping
// for 35 minutes means it is dead, whatever the reason.
//
// Nothing in here is allowed to break collection. Every call is wrapped, every
// failure is swallowed after a log line. A notification service being down
// must never cost an edit.
import { readFileSync } from "node:fs";

function topic() {
  try {
    const txt = readFileSync(new URL("../.env", import.meta.url), "utf8");
    for (const line of txt.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#") || !t.startsWith("NTFY_TOPIC=")) continue;
      return t.slice("NTFY_TOPIC=".length).trim();
    }
  } catch { /* no .env, no notifications */ }
  return "";
}

const TOPIC = topic();
export const enabled = Boolean(TOPIC);

/**
 * @param {string} title
 * @param {string} body
 * @param {object} [opts]  priority: "min"|"low"|"default"|"high"|"urgent"
 */
export async function push(title, body, { priority = "default", tags = "" } = {}) {
  if (!enabled) return false;
  try {
    const headers = {
      Title: title,
      Priority: priority,
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (tags) headers.Tags = tags;
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(TOPIC)}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.log(`  notify: ntfy returned HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (e) {
    // Never let this stop the run.
    console.log(`  notify: failed (${e.message}) - continuing`);
    return false;
  }
}

/** Progress report. Plain numbers, nothing identifying. */
export function heartbeat({ tally, budget, lastEditAt, stopAt }) {
  const arms = Object.entries(tally.arms);
  const lines = [];

  for (const [arm, a] of arms) {
    lines.push(
      `${arm}: ${a.exposures} exp · ${a.flagged} flagged · ` +
      `${a.caught_revert} caught · ${a.false_alarm} false · ${a.errors} err`,
    );
  }
  if (!arms.length) lines.push("no exposures yet");

  const pending = arms.reduce((n, [, a]) => n + a.pending, 0);
  lines.push(`${pending} awaiting their 60-min window`);
  lines.push(`budget ${budget.used.toLocaleString()}/${budget.ceiling.toLocaleString()} (${budget.pctUsed}%)`);

  const hrsLeft = (stopAt.getTime() - Date.now()) / 3600e3;
  lines.push(`${hrsLeft.toFixed(1)}h until collection stops`);
  if (lastEditAt) {
    const mins = Math.round((Date.now() - Date.parse(lastEditAt)) / 60000);
    lines.push(`last edit ${mins} min ago`);
  }

  // A split that has drifted badly is the thing worth noticing early.
  if (arms.length === 2) {
    const [a, b] = arms.map(([, v]) => v.exposures);
    const skew = Math.abs(a - b) / Math.max(1, a + b);
    if (a + b >= 40 && skew > 0.25) {
      lines.push(`WARNING: arms are ${a}/${b} - check the split`);
    }
  }

  return push(`revertlab · ${tally.total} edits`, lines.join("\n"), { tags: "bar_chart" });
}

export function died(reason, detail = "") {
  return push("revertlab STOPPED", `${reason}\n${detail}`.trim(), {
    priority: "urgent", tags: "rotating_light",
  });
}

export function started(rows) {
  return push("revertlab started", `collecting · ${rows} edits already in the log`, {
    priority: "low", tags: "white_check_mark",
  });
}
