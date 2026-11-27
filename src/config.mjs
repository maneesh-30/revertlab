// Every number the pre-registration fixes lives here, in code, on purpose.
//
// None of these are read from .env. A value in an env file can drift between
// runs without leaving a trace, and PREREGISTRATION.md names these. A judge
// checking that the run matches what was pre-registered should be able to read
// them in the source and diff them against the document.
//
// .env holds only secrets and the Wikimedia contact string.
import { readFileSync } from "node:fs";

export const FLAG = "revert_strategy";
export const KILL_SWITCH = "collection_enabled";

export const ARM_CONTROL = "rules";
export const ARM_TREATMENT = "model";

/** Groq model for the `model` arm. Pre-registered; do not change mid-run. */
export const MODEL = "openai/gpt-oss-120b";
export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
export const MAX_COMPLETION_TOKENS = 512;

/** Diff evidence cap, in characters. Pre-registered at 1,200. */
export const DIFF_CHARS = 1200;

/** One edit admitted every 3 minutes. Measured supply is ~0.88/min, so 2.6x headroom. */
export const TICK_MS = 3 * 60 * 1000;
/** How often to look for new qualifying edits to queue up. */
export const POLL_MS = 45 * 1000;

/**
 * Hard ceiling on any single outbound HTTP request.
 *
 * Node's fetch has NO default timeout. When the laptop's Wi-Fi drops mid-flight
 * the TCP connection is left half-open, and the await does not settle until
 * Windows gives up on the socket -- observed at 14 to 23 minutes, which is 5 to
 * 8 lost ticks every time. Thirty seconds is far longer than any of these calls
 * needs (Groq's p99 is under 4s) and far shorter than TICK_MS, so a dropped
 * connection now costs exactly one tick and the next one reconnects.
 *
 * Recorded as amendment 06. This changes no measurement, no assignment and no
 * metric -- only how long the collector waits before giving up on a dead socket.
 */
export const NET_TIMEOUT_MS = 30_000;

/** Self-imposed daily token ceiling. The hard free-tier limit is 200,000. */
export const DAILY_TOKEN_CEILING = 150_000;
/** Refuse to admit an edit unless this much budget remains for a worst-case call. */
export const TOKEN_RESERVE = 1_000;

/** An edit counts as reverted if mw-reverted is present 60 minutes after it. */
export const REVERT_WINDOW_MS = 60 * 60 * 1000;

export const METRIC_PRIMARY = "caught_revert";
export const METRIC_GUARDRAIL = "false_alarm";

/** Collection stops at this instant, whatever the numbers look like. */
export const STOP_AT = new Date("2026-11-28T18:00:00+05:30");

// --- population filter (pre-registered) ------------------------------------
export const WIKI_API = "https://en.wikipedia.org/w/api.php";
export const RC_PARAMS = {
  action: "query",
  list: "recentchanges",
  rcprop: "ids|title|sizes|comment|timestamp|user",
  rclimit: "100",
  rcnamespace: "0",      // articles only
  rctype: "edit",        // not creations, not log entries
  rcshow: "anon|!bot",   // anonymous IP editors, no bots
};
// plus: empty edit summary, applied in code

// --- secrets ---------------------------------------------------------------
function readEnv() {
  const out = {};
  const path = new URL("../.env", import.meta.url);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // No .env file. The collector cannot run without one, and assertSecrets()
    // below says so plainly. But everything read-only -- the monitor, tally(),
    // the calibration scripts that need no keys -- must still load, because
    // otherwise someone cloning this repository could not so much as open the
    // monitor against the committed log.
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#") || !t.includes("=")) continue;
    const i = t.indexOf("=");
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = readEnv();
export const GROQ_API_KEY = env.GROQ_API_KEY;
export const FLAGSMITH_SERVER_KEY = env.FLAGSMITH_SERVER_KEY;
export const WIKI_USER_AGENT = env.WIKI_USER_AGENT || "revertlab/0.1";

export function assertSecrets() {
  const missing = [];
  if (!GROQ_API_KEY) missing.push("GROQ_API_KEY");
  if (!FLAGSMITH_SERVER_KEY) missing.push("FLAGSMITH_SERVER_KEY");
  if (missing.length) {
    throw new Error(`.env is missing: ${missing.join(", ")}`);
  }
  if (!FLAGSMITH_SERVER_KEY.startsWith("ser.")) {
    throw new Error(
      "FLAGSMITH_SERVER_KEY does not start with 'ser.'. A client-side key " +
      "cannot record exposures from a server process.",
    );
  }
}

export const LOG_PATH = new URL("../data/edits.jsonl", import.meta.url);
