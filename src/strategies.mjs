// The two arms. Both answer the same question with the same vocabulary:
// SUSPICIOUS (likely to be reverted) or FINE.
//
// Both are pre-registered. Neither may be changed while the run is collecting.
import {
  MODEL, GROQ_URL, GROQ_API_KEY, MAX_COMPLETION_TOKENS, NET_TIMEOUT_MS,
} from "./config.mjs";

export const SUSPICIOUS = "SUSPICIOUS";
export const FINE = "FINE";

// --- arm A: rules ----------------------------------------------------------
//
// A plausible heuristic someone would actually write, not a strawman. Measured
// on 286 real edits it flags 6.3% at 44% precision against a 29.7% base rate,
// so it carries real signal -- see CALIBRATION.md section 2.
//
// No model call, no cost, no failure mode.
export function rulesArm({ delta }) {
  const flagged = delta <= -500 || Math.abs(delta) >= 1000;
  return { verdict: flagged ? SUSPICIOUS : FINE, tokens: 0 };
}

// --- arm B: model ----------------------------------------------------------

/**
 * Frozen prompt. Pre-registered. Changing this mid-run invalidates the
 * experiment, because the treatment arm would no longer be one thing.
 */
export const SYSTEM_PROMPT =
  "You review edits to Wikipedia articles. Given one edit, answer with exactly " +
  "one word: SUSPICIOUS if the edit is likely to be reverted by another editor, " +
  "or FINE if it is not. Answer with one word only.";

export function buildUserPrompt({ title, delta, evidence }) {
  const sign = delta > 0 ? "+" : "";
  return `Article: ${title}\nBytes changed: ${sign}${delta}\nDiff:\n${evidence}`;
}

/**
 * Calls Groq. Throws on failure rather than guessing -- a failed call must be
 * recorded as a failure, never silently converted into a FINE verdict. A
 * fabricated verdict is indistinguishable from a real one in the data, and
 * would bias the arm toward whichever answer the fallback picked.
 */
export async function modelArm({ title, delta, evidence }) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt({ title, delta, evidence }) },
      ],
      max_tokens: MAX_COMPLETION_TOKENS,
    }),
    signal: AbortSignal.timeout(NET_TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`groq HTTP ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }

  const json = await res.json();
  const choice = json.choices?.[0];
  const raw = (choice?.message?.content || "").trim();
  const tokens = json.usage?.total_tokens ?? 0;

  if (choice?.finish_reason === "length") {
    throw new Error(`groq reply truncated at ${MAX_COMPLETION_TOKENS} tokens`);
  }

  const upper = raw.toUpperCase();
  let verdict;
  if (upper === SUSPICIOUS) verdict = SUSPICIOUS;
  else if (upper === FINE) verdict = FINE;
  else {
    // 25/25 replies parsed cleanly in the smoke test, but if that ever changes
    // we fail loudly rather than coercing an ambiguous reply into a verdict.
    const err = new Error(`groq returned an unparseable verdict: ${JSON.stringify(raw.slice(0, 80))}`);
    err.tokens = tokens;
    throw err;
  }

  return { verdict, tokens, raw };
}
