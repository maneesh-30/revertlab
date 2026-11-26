// Verify the Flagsmith setup BEFORE collecting anything.
//
// A flag that looks right in the dashboard but is wired wrong is invisible
// until you have a day of useless data. This reads what the server-side SDK
// will actually see.
//
// Deliberately uses the ENVIRONMENT flags endpoint only, never /identities/.
// Fetching flags for an identity creates that identity in Flagsmith, which
// once an experiment is running would inject participants that are not real
// Wikipedia revisions. Config can be verified without doing that.
import { readFileSync } from "node:fs";

const ENV = new URL("../.env", import.meta.url);
const HOSTS = [
  "https://edge.api.flagsmith.com/api/v1",
  "https://api.flagsmith.com/api/v1",
];

const env = {};
for (const line of readFileSync(ENV, "utf8").split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith("#") || !t.includes("=")) continue;
  const i = t.indexOf("=");
  env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
}
const KEY = env.FLAGSMITH_SERVER_KEY;
if (!KEY) { console.error("FLAGSMITH_SERVER_KEY is empty in .env"); process.exit(1); }

console.log(`key prefix: ${KEY.slice(0, 4)}...  (${KEY.length} chars)`);
if (!KEY.startsWith("ser.")) {
  console.log("  !! does not start with 'ser.' -- this looks like a CLIENT-side key.");
  console.log("     A client-side key cannot record exposures from a server process.");
}

let flags = null, used = null;
for (const host of HOSTS) {
  try {
    const r = await fetch(`${host}/flags/`, { headers: { "X-Environment-Key": KEY } });
    if (r.ok) { flags = await r.json(); used = host; break; }
    console.log(`  ${host} -> HTTP ${r.status}`);
  } catch (e) {
    console.log(`  ${host} -> ${e.message}`);
  }
}
if (!flags) { console.error("\ncould not read flags from either host"); process.exit(1); }

const bar = "=".repeat(64);
console.log(`\nreached ${used}\n`);
console.log(bar);
console.log("EVERY FLAG THE SERVER-SIDE SDK CAN SEE");
console.log(bar);
for (const f of flags) {
  const mv = f.multivariate_feature_state_values ?? [];
  console.log(`\n  ${f.feature.name}`);
  console.log(`    enabled            ${f.enabled}`);
  console.log(`    type               ${f.feature.type}`);
  console.log(`    control value      ${JSON.stringify(f.feature_state_value)}`);
  if (mv.length) {
    let allocated = 0;
    for (const v of mv) {
      const val = v.multivariate_feature_option?.value;
      console.log(`    variation          ${JSON.stringify(val)} at ${v.percentage_allocation}%`);
      allocated += v.percentage_allocation;
    }
    console.log(`    control gets       ${100 - allocated}%`);
  } else {
    console.log("    variations         none");
  }
}

// ---- the checks that matter -------------------------------------------
console.log("\n" + bar);
console.log("CHECKS");
console.log(bar);
const problems = [];
const ok = (label, pass, detail = "") => {
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}${detail ? "  -- " + detail : ""}`);
  if (!pass) problems.push(label);
};

// Does THIS endpoint expose multivariate options at all? Use a flag already
// known to have one as the control. signup_form has a live variation with
// hundreds of exposures behind it; if even that reports none, the endpoint
// is the limitation, not the flag.
const anyMv = flags.some((f) => (f.multivariate_feature_state_values ?? []).length);
if (!anyMv) {
  console.log("  NOTE  this endpoint returns no multivariate options for ANY flag,");
  console.log("        including ones known to have live variations. Flagsmith");
  console.log("        resolves variations per identity, as the UI warns. Weights");
  console.log("        therefore cannot be checked from here -- read them in the");
  console.log("        dashboard, or via an identity call once no experiment is at");
  console.log("        risk of enrolling the test identity.\n");
}

const rs = flags.find((f) => f.feature.name === "revert_strategy");
ok("revert_strategy exists", !!rs);
if (rs) {
  const mv = rs.multivariate_feature_state_values ?? [];
  const values = mv.map((v) => v.multivariate_feature_option?.value);
  const alloc = mv.reduce((a, v) => a + v.percentage_allocation, 0);

  ok("  enabled", rs.enabled === true, rs.enabled ? "" : "disabled flags serve nothing");
  ok("  type is multivariate", rs.feature.type === "MULTIVARIATE", `got ${rs.feature.type}`);
  ok("  control value is exactly 'rules'", rs.feature_state_value === "rules",
    `got ${JSON.stringify(rs.feature_state_value)}`);

  if (anyMv) {
    ok("  exactly one variation", mv.length === 1, `got ${mv.length}`);
    ok("  variation value is exactly 'model'", values.includes("model"),
      `got ${JSON.stringify(values)}`);
    ok("  variation weight is 50%", alloc === 50,
      `variations total ${alloc}%, control gets ${100 - alloc}%`);
  } else {
    console.log("  SKIP  variation value and weight -- not visible from this endpoint");
  }
}

const ce = flags.find((f) => f.feature.name === "collection_enabled");
ok("collection_enabled exists", !!ce);
if (ce) ok("  enabled (kill switch is open)", ce.enabled === true);

const sf = flags.find((f) => f.feature.name === "signup_form");
if (sf) console.log("\n  note: signup_form is visible too -- the rehearsal flag, untouched.");

console.log("\n" + bar);
if (problems.length) {
  console.log(`${problems.length} PROBLEM(S) -- do not start collecting:`);
  for (const p of problems) console.log(`  - ${p.trim()}`);
  process.exitCode = 1;
} else {
  console.log("Everything checkable from here is correct.");
  console.log("");
  console.log("Still NOT verified by this script, and all required for exposures:");
  console.log("  - the 50/50 weight split (dashboard only, see note above)");
  console.log("  - remote evaluation -- local evaluation records zero exposures");
  console.log("  - the experiment being started in the dashboard");
}
