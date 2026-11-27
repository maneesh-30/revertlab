// Flagsmith: assignment, exposures, conversions.
//
// API verified against @flagsmith/flagsmith 12.6.0's own type definitions,
// not from memory:
//   getExperimentFlag(featureName) -> IFlagsmithFeature | null
//       Takes NO identity argument. It resolves for the CURRENTLY identified
//       user, so identify() must be awaited first.
//   IFlagsmithFeature = { enabled, value, variant?, reason?, experiment? }
//   IFlagsmithExperiment = { id, name, inExperiment }
//       with the comment "Whether this identity is enrolled. `variant` alone
//       cannot tell." -- which is why this module checks inExperiment and not
//       just the variant.
//   trackEvent(event, { identifier }) -- takes an explicit identifier, which
//       is what makes delayed conversions possible: by the time a conversion
//       is known, the "current" identity is a different edit entirely.
//   flushEvents() -> Promise<void>
import { createFlagsmithInstance } from "@flagsmith/flagsmith/isomorphic";
import {
  FLAG, KILL_SWITCH, ARM_CONTROL, ARM_TREATMENT, FLAGSMITH_SERVER_KEY, NET_TIMEOUT_MS,
} from "./config.mjs";

const EDGE = "https://edge.api.flagsmith.com/api/v1";

let client = null;

export async function init() {
  client = createFlagsmithInstance();
  await client.init({
    environmentID: FLAGSMITH_SERVER_KEY,
    // Events must be on, or getExperimentFlag degrades to a plain flag read
    // and records nothing at all.
    enableEvents: true,
    // Local evaluation is NOT enabled. It buckets identities in-process and
    // records zero exposures, which looks exactly like working code.
    cacheFlags: false,
  });
  return client;
}

/**
 * The kill switch, read WITHOUT identifying anyone.
 *
 * Deliberately a plain REST call rather than the SDK, because any
 * identity-scoped read creates that identity in Flagsmith. The collector asks
 * this every tick; doing it through identify() would mint a junk identity
 * every three minutes for three days.
 */
export async function killSwitchOpen() {
  const res = await fetch(`${EDGE}/flags/`, {
    headers: { "X-Environment-Key": FLAGSMITH_SERVER_KEY },
    signal: AbortSignal.timeout(NET_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`flagsmith flags HTTP ${res.status}`);
  const flags = await res.json();
  const f = flags.find((x) => x.feature?.name === KILL_SWITCH);
  if (!f) throw new Error(`kill switch flag '${KILL_SWITCH}' not found`);
  return f.enabled === true;
}

/**
 * Assign one revision to an arm. THIS IS WHAT RECORDS THE EXPOSURE, so it must
 * not be called for an edit we are not going to follow through on.
 *
 * Returns { arm, inExperiment, variant, value }.
 *
 * inExperiment false means Flagsmith did NOT enrol this identity and no
 * exposure was recorded -- usually because the experiment has not been started
 * in the dashboard. The caller must treat that as fatal rather than carrying
 * on, because every edit processed in that state is data that silently does
 * not exist.
 */
export async function assign(revid) {
  await client.identify(String(revid));
  const flag = client.getExperimentFlag(FLAG);
  if (!flag) {
    return { arm: null, inExperiment: false, variant: null, value: null,
      why: `getExperimentFlag('${FLAG}') returned null` };
  }
  // MEASURED on the live experiment, 2026-11-26. Neither arm returns its
  // value in `variant`:
  //
  //     treatment   variant "Variant_1"   value "model"
  //     control     variant "control"     value "rules"
  //
  // So `flag.variant ?? flag.value` -- the obvious form, and the one the
  // Winnow project's code suggested -- yields "Variant_1" and "control",
  // neither of which matches an arm name. Both would fall through to the
  // control branch, every edit would run the rules strategy, and the run
  // would be an accidental A/A test: no error, no tokens spent, no symptom,
  // and three days of data measuring nothing.
  //
  // So: recognise either spelling, and refuse to guess at anything else.
  const label = flag.variant ?? (typeof flag.value === "string" ? flag.value : null);
  const arm = resolveArm(label);

  return {
    arm,                                   // null means unrecognised -- caller must stop
    label,                                 // exactly what Flagsmith said
    inExperiment: flag.experiment?.inExperiment === true,
    variant: flag.variant ?? null,
    value: flag.value ?? null,
    experiment: flag.experiment?.name ?? null,
    reason: flag.reason ?? null,
  };
}

const CONTROL_LABELS = new Set([ARM_CONTROL, "control", "Control"]);
const TREATMENT_LABELS = new Set([ARM_TREATMENT, "Variant_1", "variant_1"]);

/** Map whatever Flagsmith returned onto one of our two arms, or null. */
export function resolveArm(label) {
  if (label == null) return null;
  const s = String(label).trim();
  if (CONTROL_LABELS.has(s)) return ARM_CONTROL;
  if (TREATMENT_LABELS.has(s)) return ARM_TREATMENT;
  return null;
}

/**
 * Fire a conversion for an edit assigned earlier, possibly hours ago. The
 * explicit identifier is the whole point -- the SDK's current identity by now
 * belongs to some other edit.
 */
export function conversion(metric, revid) {
  client.trackEvent(metric, { identifier: String(revid) });
}

/**
 * Events are buffered. Call this after each reconcile pass so conversions do
 * not sit in memory waiting on a timer that may never fire.
 */
export async function flush() {
  if (client) await client.flushEvents();
}

/**
 * Proper shutdown. Per the SDK's own docs: "polling and realtime updates stop,
 * and buffered events are sent, retries included. Resolves once they are sent,
 * or after timeoutMs, whichever comes first."
 *
 * Use this rather than flushEvents() when exiting. flushEvents leaves the
 * event processor's timer running, and calling process.exit() while that
 * handle is mid-close crashes Node on Windows with a libuv assertion -- after
 * which you cannot tell whether the last events made it out.
 */
export async function close(timeoutMs = 15_000) {
  if (client) await client.close(timeoutMs);
  client = null;
}
