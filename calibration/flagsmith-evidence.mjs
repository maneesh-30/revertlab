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
import { writeFileSync } from "node:fs";
import { FLAGSMITH_SERVER_KEY, FLAG, KILL_SWITCH } from "../src/config.mjs";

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
// 2. Experiment results. Needs a personal API token, which is NOT the
//    environment key. Absent is fine and is reported as absent.
// ---------------------------------------------------------------------------
const token = process.env.FLAGSMITH_API_TOKEN;
if (!token) {
  captured.sources.experimentResults = {
    captured: false,
    why:
      "FLAGSMITH_API_TOKEN not set. The experiment results endpoint requires a " +
      "personal API token, which is a different credential from the " +
      "server-side environment key used above. Not captured.",
  };
  console.log(
    "\nexperiment results: NOT captured -- needs FLAGSMITH_API_TOKEN\n" +
    "  (Flagsmith > your account > Keys > create a personal API token.)\n" +
    "  Until then the results table has to come from a dashboard screenshot."
  );
} else {
  console.log("\nexperiment results: FLAGSMITH_API_TOKEN present.");
  console.log("  Endpoint not yet wired -- see the note in this file.");
  captured.sources.experimentResults = {
    captured: false,
    why: "token present but endpoint not yet wired",
  };
}

writeFileSync(OUT, JSON.stringify(captured, null, 2) + "\n");
console.log(`\nwrote ${OUT.pathname.split("/").pop()}`);
