// Capture what Flagsmith itself says about this experiment, to a file.
//
//   node calibration/flagsmith-snapshot.mjs
//
// WHY THIS EXISTS. Every other number this project publishes is counted from
// data/edits.jsonl by src/analysis.mjs -- our own arithmetic over our own log.
// That is reproducible, but it is not independent. This script fetches the
// figures Flagsmith computed from its own exposure and conversion records,
// through its Management API, and writes them to data/flagsmith-snapshot.json
// so the published page can show both side by side.
//
// It needs FLAGSMITH_API_TOKEN, which is an ORGANISATION API token created at
// Flagsmith > your organisation > API Access. It is NOT the ser.* environment
// key the collector uses, and it is not required to run the experiment -- only
// to read the results back out.
//
// READ-ONLY. This script performs one POST, to /exposures/refresh/, which asks
// Flagsmith to recompute its own snapshot. That endpoint is why an earlier
// reading of this data was wrong: /exposures/ returns null until a refresh has
// been requested, and a null was mistaken for "no data". See amendment 08.
import { writeFileSync, readFileSync } from "node:fs";

const B = "https://api.flagsmith.com";
const ENV = "Dqurd3QDhhoTLWm5Z4YkaP";   // the environment the collector runs against
const EXPERIMENT = 568;
const FEATURE = 305092;

const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("=") && !l.trim().startsWith("#"))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
);
const TOKEN = process.env.FLAGSMITH_API_TOKEN || env.FLAGSMITH_API_TOKEN;
if (!TOKEN) {
  console.error("FLAGSMITH_API_TOKEN not set. Nothing captured; the page will omit this table.");
  process.exit(1);
}
const H = { Authorization: `Api-Key ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const refresh = await fetch(`${B}/api/v1/environments/${ENV}/experiments/${EXPERIMENT}/exposures/refresh/`,
  { method: "POST", headers: H, body: "{}", signal: AbortSignal.timeout(30_000) });
console.log(`refresh requested -> HTTP ${refresh.status}`);
await sleep(12_000);

const exp = await (await fetch(`${B}/api/v1/environments/${ENV}/experiments/${EXPERIMENT}/exposures/`,
  { headers: H, signal: AbortSignal.timeout(25_000) })).json();
const results = await (await fetch(`${B}/api/v1/environments/${ENV}/experiments/results/?feature=${FEATURE}`,
  { headers: H, signal: AbortSignal.timeout(25_000) })).json();
const meta = await (await fetch(`${B}/api/v1/environments/${ENV}/experiments/${EXPERIMENT}/`,
  { headers: H, signal: AbortSignal.timeout(25_000) })).json();

const points = exp?.exposures?.payload?.timeseries?.points ?? [];
const arms = {};
for (const p of points) {
  for (const [k, n] of Object.entries(p.new_identities ?? {})) arms[k] = (arms[k] ?? 0) + n;
}

const snapshot = {
  capturedAt: new Date().toISOString(),
  asOf: exp?.exposures?.as_of ?? null,
  experiment: { id: meta?.id, name: meta?.name, status: meta?.status, startedAt: meta?.started_at },
  // Which metrics are actually BOUND to the experiment. The guardrail is not,
  // and the page must not imply Flagsmith has an opinion about it.
  metricsBound: (meta?.metrics ?? []).map((m) => ({ name: m.metric_name, direction: m.expected_direction })),
  exposuresByArm: arms,
  buckets: points.length,
  firstBucket: points[0]?.bucket ?? null,
  lastBucket: points.at(-1)?.bucket ?? null,
  statistics: results?.statistics ?? null,
  variants: results?.variants ?? [],
};

writeFileSync(new URL("../data/flagsmith-snapshot.json", import.meta.url),
  JSON.stringify(snapshot, null, 2) + "\n");

console.log("");
console.log(`  experiment    ${snapshot.experiment.name} (${snapshot.experiment.status})`);
console.log(`  metrics bound ${snapshot.metricsBound.map((m) => `${m.name} ${m.direction}`).join(", ") || "(none)"}`);
console.log(`  as of         ${snapshot.asOf}`);
console.log(`  buckets       ${snapshot.buckets}  (${snapshot.firstBucket} .. ${snapshot.lastBucket})`);
console.log(`  exposures     ${JSON.stringify(snapshot.exposuresByArm)}`);
console.log(`  winner        ${snapshot.statistics?.winner ?? "none yet"}`);
console.log("");
console.log("  -> data/flagsmith-snapshot.json");
