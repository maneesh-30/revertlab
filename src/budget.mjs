// Measured token budget, enforced at intake.
//
// TWO THINGS MATTER HERE.
//
// 1. It counts ACTUAL tokens reported by Groq, not an estimate. Estimates
//    drift; the measured mean is 422 per call but the largest observed was
//    905. A guard built on the mean would be wrong 40% of the time.
//
// 2. It gates BOTH arms. The `rules` arm is free and would happily run all
//    night after `model` had exhausted its quota. The arms would diverge,
//    Flagsmith would report a sample ratio mismatch, and the entire run would
//    be void. So nothing is admitted unless a worst-case model call could be
//    afforded, whichever arm the edit turns out to be assigned.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DAILY_TOKEN_CEILING, TOKEN_RESERVE } from "./config.mjs";

const STATE = new URL("../data/budget.json", import.meta.url);

// Groq's reset boundary is not documented publicly. UTC midnight is the
// assumption. If it is wrong we are conservative either way, because our
// ceiling is 150,000 against a hard limit of 200,000.
const today = () => new Date().toISOString().slice(0, 10);

function load() {
  try {
    const s = JSON.parse(readFileSync(STATE, "utf8"));
    if (s.day === today()) return s;
  } catch { /* first run, or a new day */ }
  return { day: today(), used: 0, calls: 0, halts: 0 };
}

function save(s) {
  mkdirSync(dirname(fileURLToPath(STATE)), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
}

let state = load();

function roll() {
  if (state.day !== today()) {
    state = { day: today(), used: 0, calls: 0, halts: 0 };
    save(state);
  }
}

/** Tokens spent today, read back from disk so a restart cannot reset it. */
export function used() {
  roll();
  return state.used;
}

export function remaining() {
  return Math.max(0, DAILY_TOKEN_CEILING - used());
}

/**
 * May we admit another edit? Answered as if the edit will go to the `model`
 * arm, because at intake we do not yet know which arm it will get -- and must
 * not find out, since asking Flagsmith is what records the exposure.
 */
export function canAdmit() {
  return remaining() >= TOKEN_RESERVE;
}

export function record(tokens) {
  roll();
  state.used += tokens || 0;
  state.calls += 1;
  save(state);
}

export function recordHalt() {
  roll();
  state.halts += 1;
  save(state);
}

export function summary() {
  roll();
  return {
    day: state.day,
    used: state.used,
    ceiling: DAILY_TOKEN_CEILING,
    remaining: remaining(),
    calls: state.calls,
    halts: state.halts,
    pctUsed: ((100 * state.used) / DAILY_TOKEN_CEILING).toFixed(1),
  };
}
