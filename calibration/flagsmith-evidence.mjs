// Capture Flagsmith's own words as committed evidence.
//
// A judge cannot open our dashboard. So whatever Flagsmith says about this
// experiment has to be in the repository, in Flagsmith's own response format,
// not retyped by us into a table.
//
// Two sources, with different credentials:
//
//   1. The ENVIRONMENT endpoint, with the server-side key we already have.
//      Proves the flag exists, that it is multivariate, and what weights the
//      variations carry. No extra credential needed.
//
//   2. The ADMIN endpoint, which holds the experiment results themselves
//      (exposures, conversions, win probability). That needs a personal API
//      token, which is a different credential from the environment key.
//      If FLAGSMITH_API_TOKEN is absent we skip it and say so, rather than
//      failing or pretending.
//
// Read-only. Creates no identity: this calls /flags/ (environment-wide) and
// never /identities/, because an identity-scoped read mints the identity and
// would inject a non-participant into a running experiment.
import { writeFileSync, readFileSync } from "node:fs";
import { FLAGSMITH_SERVER_KEY, FLAG, KILL_SWITCH } from "../src/config.mjs";

/** The environment the collector runs against, and the experiment on it. */
const ADMIN_ENV = "Dqurd3QDhhoTLWm5Z4YkaP";
const EXPERIMENT_ID = 568;
const FEATURE_ID = 305092;

const ENV_FILE = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
);

const EDGE = "https://edge.api.flagsmith.com/api/v1";
const OUT = new URL("../data/flagsmith-evidence.json", import.meta.url);

if (!FLAGSMITH_SERVER_KEY) {
  console.error("No FLAGSMITH_SERVER_KEY in .env. This script needs it.");
  process.exit(1);
}

const captured = {
  capturedAt: new Date().toISOString(),
  note:
    "Raw Flagsmith API responses, committed as evidence because the dashboard " +
    "is not public. Nothing here is retyped or summarised.",
  sources: {},
};

// ---------------------------------------------------------------------------
// 1. Environment flags. Server-side key.
// ---------------------------------------------------------------------------
{
  const res = await fetch(`${EDGE}/flags/`, {
    headers: { "X-Environment-Key": FLAGSMITH_SERVER_KEY },
  });
  if (!res.ok) {
    console.error(`environment flags: HTTP ${res.status}`);
    process.exit(1);
  }
  const body = await res.json();
  captured.sources.environmentFlags = {
    endpoint: `${EDGE}/flags/`,
    credential: "server-side environment key",
    status: res.status,
    body,
  };

  const flag = body.find((f) => f.feature?.name === FLAG);
  const kill = body.find((f) => f.feature?.name === KILL_SWITCH);

  console.log(`environment flags: ${body.length} flags\n`);
  if (!flag) {
    console.log(`  !! '${FLAG}' NOT FOUND -- the experiment flag is missing`);
  } else {
    console.log(`  ${FLAG}`);
    console.log(`     feature id         ${flag.feature.id}`);
    console.log(`     type               ${flag.feature.type}`);
    console.log(`     enabled            ${flag.enabled}`);
    console.log(`     value              ${JSON.stringify(flag.feature_state_value)}`);
    console.log(`     reason             ${flag.reason}`);
    // NOTE: this endpoint is identity-less, so it returns the CONTROL value
    // and no variation weights -- multivariate allocation is resolved per
    // identity, which is the whole point. feature.type is therefore the only
    // confirmation available here that this is a split test at all.
    if (flag.feature.type !== "MULTIVARIATE") {
      console.log(`     !! type is ${flag.feature.type}, not MULTIVARIATE -- not a split test`);
    } else {
      console.log(`     (weights and per-arm results are not in this endpoint:`);
      console.log(`      allocation is resolved per identity. See section 2.)`);
    }
  }
  if (kill) console.log(`\n  ${KILL_SWITCH}      enabled ${kill.enabled}`);
}

// ---------------------------------------------------------------------------
// 2. Experiment results. Needs an ORGANISATION API token, which is NOT the
//    environment key. Absent is fine and is reported as absent.
//
//    The token is created at Flagsmith > your organisation name in the top
//    bar > API Access > Create API Key. It is sent as "Api-Key <token>".
//    (An earlier version of this file said "your account > Keys". Wrong menu.)
//
//    IMPORTANT, and the reason an earlier reading of this data was wrong:
//    /exposures/ returns null until a snapshot has been requested through
//    /exposures/refresh/. A null here means "nobody asked for a snapshot
//    yet", NOT "no data exists". Mistaking one for the other produced
//    amendment 07, which amendment 08 corrects.
// ---------------------------------------------------------------------------
const token = process.env.FLAGSMITH_API_TOKEN ?? ENV_FILE.FLAGSMITH_API_TOKEN;
const SNAPSHOT = new URL("../data/flagsmith-snapshot.json", import.meta.url);

if (!token) {
  captured.sources.experimentResults = {
    captured: false,
    why:
      "FLAGSMITH_API_TOKEN not set. The experiment results endpoint requires " +
      "an organisation API token, a different credential from the " +
      "server-side environment key used above. Not captured.",
  };
  console.log(
    "\nexperiment results: NOT captured -- needs FLAGSMITH_API_TOKEN\n" +
    "  (Flagsmith > organisation name, top bar > API Access > Create API Key.)"
  );
} else {
  const H = { Authorization: `Api-Key ${token}`, "Content-Type": "application/json", Accept: "application/json" };
  const B = "https://api.flagsmith.com";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const refresh = await fetch(`${B}/api/v1/environments/${ADMIN_ENV}/experiments/${EXPERIMENT_ID}/exposures/refresh/`,
    { method: "POST", headers: H, body: "{}", signal: AbortSignal.timeout(30_000) });
  console.log(`\nexperiment results: refresh requested -> HTTP ${refresh.status}`);
  await sleep(12_000);

  const get = async (u) => {
    const r = await fetch(u, { headers: H, signal: AbortSignal.timeout(25_000) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const exposures = await get(`${B}/api/v1/environments/${ADMIN_ENV}/experiments/${EXPERIMENT_ID}/exposures/`);
  const results   = await get(`${B}/api/v1/environments/${ADMIN_ENV}/experiments/results/?feature=${FEATURE_ID}`);
  const meta      = await get(`${B}/api/v1/environments/${ADMIN_ENV}/experiments/${EXPERIMENT_ID}/`);

  const points = exposures.body?.exposures?.payload?.timeseries?.points ?? [];
  const arms = {};
  for (const pt of points) {
    for (const [k, n] of Object.entries(pt.new_identities ?? {})) arms[k] = (arms[k] ?? 0) + n;
  }

  captured.sources.experimentResults = {
    captured: true,
    credential: "organisation API token",
    endpoints: {
      exposures: `/environments/${ADMIN_ENV}/experiments/${EXPERIMENT_ID}/exposures/`,
      results: `/environments/${ADMIN_ENV}/experiments/results/?feature=${FEATURE_ID}`,
    },
    status: { exposures: exposures.status, results: results.status, meta: meta.status },
    exposuresByArm: arms,
    body: { exposures: exposures.body, results: results.body },
  };

  // The compact form the published page reads. Kept as its own file so
  // src/publish.mjs does not have to parse the raw API bodies above.
  const snapshot = {
    capturedAt: new Date().toISOString(),
    asOf: exposures.body?.exposures?.as_of ?? null,
    experiment: {
      id: meta.body?.id, name: meta.body?.name,
      status: meta.body?.status, startedAt: meta.body?.started_at,
    },
    // Which metrics are BOUND to the experiment. Only the primary is. The
    // guardrail is not, so no Flagsmith output is evidence about the veto.
    metricsBound: (meta.body?.metrics ?? []).map((m) => ({ name: m.metric_name, direction: m.expected_direction })),
    exposuresByArm: arms,
    buckets: points.length,
    firstBucket: points[0]?.bucket ?? null,
    lastBucket: points.at(-1)?.bucket ?? null,
    statistics: results.body?.statistics ?? null,
    variants: results.body?.variants ?? [],
  };
  writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 2) + "\n");

  console.log(`  experiment    ${snapshot.experiment.name} (${snapshot.experiment.status})`);
  console.log(`  metrics bound ${snapshot.metricsBound.map((m) => `${m.name} ${m.direction}`).join(", ") || "(none)"}`);
  console.log(`  as of         ${snapshot.asOf}`);
  console.log(`  buckets       ${snapshot.buckets}  (${snapshot.firstBucket} .. ${snapshot.lastBucket})`);
  console.log(`  exposures     ${JSON.stringify(snapshot.exposuresByArm)}`);
  console.log(`  winner        ${snapshot.statistics?.winner ?? "none yet -- collecting data"}`);
  console.log(`  -> data/flagsmith-snapshot.json`);
}

writeFileSync(OUT, JSON.stringify(captured, null, 2) + "\n");
console.log(`\nwrote ${OUT.pathname.split("/").pop()}`);
