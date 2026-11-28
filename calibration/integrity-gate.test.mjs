// Does the gate actually fail?
//
// A gate that cannot fail is decoration. This builds deliberately broken
// fixtures in a temp directory, runs the real gate against each one, and
// asserts the exit code and which check fired.
//
//   node calibration/integrity-gate.test.mjs
//
// Standard library only, no network, and it never touches data/. The fixtures
// are obviously fake rows (revision ids 1000+, one every three minutes from
// 2026-01-01) and exist only to prove the checks bite.
import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOUR = 3_600_000;
const GATE = new URL("./integrity-gate.mjs", import.meta.url);

/** 400 clean rows: even split, labels agreeing, nothing reverted. */
function cleanRows() {
  const rows = [];
  const base = Date.parse("2026-01-01T00:00:00Z");
  for (let i = 0; i < 400; i++) {
    const arm = i % 2 ? "model" : "rules";
    const label = arm === "rules" ? "control" : "Variant_1";
    rows.push({
      revid: 1000 + i,
      arm,
      assignedAt: new Date(base + i * 180_000).toISOString(),
      flagsmithLabel: label,
      flagsmithVariant: label,
      flagsmithValue: arm,
      verdict: "FINE",
      outcome: "not_reverted",
      conversion: null,
    });
  }
  return rows;
}

/** A Flagsmith snapshot that agrees with the given rows, hour by hour. */
function evidenceFor(rows, mutate = (p) => p) {
  const per = new Map();
  for (const r of rows) {
    const h = Math.floor(Date.parse(r.assignedAt) / HOUR) * HOUR;
    const m = per.get(h) ?? { control: 0, Variant_1: 0 };
    m[r.arm === "rules" ? "control" : "Variant_1"]++;
    per.set(h, m);
  }
  let points = [...per]
    .sort((a, b) => a[0] - b[0])
    .map(([h, m]) => ({
      bucket: new Date(h).toISOString().replace("Z", "+00:00"),
      new_identities: { ...m },
    }));
  points = mutate(points);
  const last = Date.parse(points[points.length - 1].bucket) + HOUR;
  return {
    sources: {
      experimentResults: {
        body: {
          exposures: {
            exposures: {
              as_of: new Date(last).toISOString(),
              payload: { timeseries: { points } },
            },
          },
        },
      },
    },
  };
}

// name -> { rows, evidence|null, expect: "pass"|"fail", fires }
const CASES = {
  "clean, no snapshot": {
    rows: cleanRows(), evidence: null, expect: "pass",
  },
  "clean, snapshot agrees": {
    rows: cleanRows(), evidence: (r) => evidenceFor(r), expect: "pass",
  },
  "duplicate revision": {
    rows: (() => { const r = cleanRows(); r.push({ ...r[7] }); return r; })(),
    evidence: null, expect: "fail", fires: "no duplicate revisions",
  },
  "lopsided split": {
    rows: cleanRows().map((r, i) => {
      if (i % 10 === 0) return r;
      return { ...r, arm: "model", flagsmithLabel: "Variant_1", flagsmithVariant: "Variant_1", flagsmithValue: "model" };
    }),
    evidence: null, expect: "fail", fires: "assignment balance",
  },
  "label disagrees with arm": {
    rows: (() => { const r = cleanRows(); r[2].flagsmithLabel = "Variant_1"; return r; })(),
    evidence: null, expect: "fail", fires: "arm labels",
  },
  "label this code never heard of": {
    rows: (() => { const r = cleanRows(); r[6].flagsmithLabel = "variant-2"; return r; })(),
    evidence: null, expect: "fail", fires: "arm labels",
  },
  "reverts correlate with the arm": {
    rows: cleanRows().map((r, i) => ({
      ...r,
      outcome: (r.arm === "model") === (i % 4 !== 0) ? "reverted" : "not_reverted",
    })),
    evidence: null, expect: "fail", fires: "answer key independent",
  },
  "log ahead of Flagsmith": {
    rows: cleanRows(),
    evidence: (r) => evidenceFor(r, (p) => {
      p[0].new_identities.control = Math.max(0, p[0].new_identities.control - 4);
      return p;
    }),
    expect: "fail", fires: "exposure accounting",
  },
  "one hour wildly out": {
    rows: cleanRows(),
    evidence: (r) => evidenceFor(r, (p) => { p[1].new_identities.Variant_1 += 9; return p; }),
    expect: "fail", fires: "hour by hour",
  },
};

const dir = mkdtempSync(join(tmpdir(), "revertlab-gate-"));
mkdirSync(join(dir, "calibration"));
mkdirSync(join(dir, "data"));
copyFileSync(GATE, join(dir, "calibration", "integrity-gate.mjs"));

let failures = 0;
console.log("");
console.log("  does the integrity gate actually fail?");
console.log("  " + "-".repeat(70));

for (const [name, c] of Object.entries(CASES)) {
  writeFileSync(join(dir, "data", "edits.jsonl"),
    c.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const evPath = join(dir, "data", "flagsmith-evidence.json");
  if (c.evidence) writeFileSync(evPath, JSON.stringify(c.evidence(c.rows)));
  else rmSync(evPath, { force: true });

  let out = "";
  let code = 0;
  try {
    out = execFileSync(process.execPath, [join(dir, "calibration", "integrity-gate.mjs")],
      { encoding: "utf8" });
  } catch (e) {
    code = e.status ?? 1;
    out = (e.stdout ?? "") + (e.stderr ?? "");
  }

  const wantCode = c.expect === "pass" ? 0 : 1;
  const codeOk = code === wantCode;
  // the named check must be the one reporting FAIL
  const firedOk = !c.fires ||
    out.split("\n").some((l) => l.includes("FAIL") && l.includes(c.fires));
  const ok = codeOk && firedOk;
  if (!ok) failures++;

  console.log("  " + (ok ? "ok  " : "NOT OK") + "  " + name.padEnd(34) +
    " exit " + code + " (want " + wantCode + ")" +
    (c.fires ? "  fires: " + (firedOk ? c.fires : "WRONG CHECK") : ""));
  if (!ok) {
    console.log(out.split("\n").filter((l) => /PASS|FAIL|SKIP|GATE/.test(l))
      .map((l) => "          " + l.trim()).join("\n"));
  }
}

rmSync(dir, { recursive: true, force: true });
console.log("  " + "-".repeat(70));
console.log("  " + (Object.keys(CASES).length - failures) + "/" + Object.keys(CASES).length +
  " cases behaved as specified");
console.log("");
process.exit(failures ? 1 : 0);
