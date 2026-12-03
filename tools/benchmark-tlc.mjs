import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKSPACE_ROOT = path.resolve(__dirname, "..");
const TLA_DIR = path.join(WORKSPACE_ROOT, "tla");
const REPORT_DIR = path.join(WORKSPACE_ROOT, "artifacts", "tlc-reports");
const STATES_DIR = path.join(TLA_DIR, "states");

function findJavaExecutable() {
  const localJdkRoot = path.join(WORKSPACE_ROOT, "tools", "jdk");
  if (fs.existsSync(localJdkRoot)) {
    const queue = [localJdkRoot];
    while (queue.length > 0) {
      const dir = queue.shift();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) queue.push(full);
        else if (entry.isFile() && entry.name.toLowerCase() === "java.exe") {
          return full;
        }
      }
    }
  }
  return "java";
}

function runScalingCase(javaExe, tlaJar, cfg) {
  fs.mkdirSync(STATES_DIR, { recursive: true });
  const cfgPath = path.join(STATES_DIR, `${cfg.id}.cfg`);
  const metaDir = path.join(STATES_DIR, `bench_${cfg.id}`);
  if (fs.existsSync(metaDir)) fs.rmSync(metaDir, { recursive: true, force: true });
  fs.mkdirSync(metaDir, { recursive: true });

  const tradeLiteral = `{${cfg.trades.map((t) => `"${t}"`).join(", ")}}`;
  const specFile = cfg.specFile ?? "PolicyC_MultiTrade.tla";
  const specName = cfg.checkLiveness
    ? cfg.livenessSpecName ?? "LivenessSpecMulti"
    : "Spec";
  const invariantName = cfg.invariantName ?? "SafetyInvariantMulti";
  const propertyName = cfg.propertyName ?? "LivenessMulti";

  const cfgLines = [
    "CONSTANTS",
    `    TradeSet = ${tradeLiteral}`,
    `    MaxEpoch = ${cfg.maxEpoch}`,
    `    MaxReorgs = ${cfg.maxReorgs}`,
    ...(cfg.initialSupply !== undefined
      ? [`    InitialSupply = ${cfg.initialSupply}`]
      : []),
    ...(cfg.maxTampered !== undefined
      ? [`    MaxTampered = ${cfg.maxTampered}`]
      : []),
    ...(cfg.maxDups !== undefined
      ? [`    MaxDups = ${cfg.maxDups}`]
      : []),
    "",
    `SPECIFICATION ${specName}`,
    "",
    `INVARIANT ${invariantName}`,
    ...(cfg.checkLiveness ? [`PROPERTY ${propertyName}`] : []),
    "",
  ];
  fs.writeFileSync(cfgPath, cfgLines.join("\n"), "utf8");

  const startMs = Date.now();
  const res = spawnSync(
    javaExe,
    [
      "-XX:+UseParallelGC",
      "-cp",
      tlaJar,
      "tlc2.TLC",
      "-workers",
      "4",
      "-lncheck",
      "final",
      "-metadir",
      metaDir,
      "-config",
      cfgPath,
      path.join(TLA_DIR, specFile),
    ],
    { cwd: TLA_DIR, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }
  );
  const elapsedMs = Date.now() - startMs;
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const statesMatch = out.match(
    /([\d,]+)\s+states generated,\s+([\d,]+)\s+distinct states found,\s+([\d,]+)\s+states left/i
  );
  const depthMatch = out.match(/The depth of the complete state graph search is\s+([\d,]+)/i);
  const parseNum = (s) => (s ? Number(s.replaceAll(",", "")) : null);
  const passed =
    res.status === 0 &&
    /Model checking completed\.\s*No error has been found\./i.test(out);

  return {
    id: cfg.id,
    spec: specFile.replace(".tla", ""),
    tradesCount: cfg.trades.length,
    initialSupply: cfg.initialSupply ?? null,
    maxEpoch: cfg.maxEpoch,
    maxReorgs: cfg.maxReorgs,
    checkLiveness: cfg.checkLiveness,
    passed,
    statesGenerated: statesMatch ? parseNum(statesMatch[1]) : null,
    distinctStates: statesMatch ? parseNum(statesMatch[2]) : null,
    graphDepth: depthMatch ? parseNum(depthMatch[1]) : null,
    elapsedMs,
  };
}

function main() {
  const javaExe = findJavaExecutable();
  const tlaJar = path.join(WORKSPACE_ROOT, "tools", "tla", "tla2tools.jar");
  fs.mkdirSync(REPORT_DIR, { recursive: true });

  const matrix = [
    { id: "t1_e2_r0", trades: ["t1"], maxEpoch: 2, maxReorgs: 0, checkLiveness: true },
    { id: "t1_e3_r1", trades: ["t1"], maxEpoch: 3, maxReorgs: 1, checkLiveness: true },
    { id: "t1_e4_r2", trades: ["t1"], maxEpoch: 4, maxReorgs: 2, checkLiveness: true },
    { id: "t2_e2_r0", trades: ["t1", "t2"], maxEpoch: 2, maxReorgs: 0, checkLiveness: true },
    { id: "t2_e3_r1", trades: ["t1", "t2"], maxEpoch: 3, maxReorgs: 1, checkLiveness: false },
    {
      id: "timeout_t2_s1_e2_r1",
      specFile: "PolicyC_TimeoutAndContention.tla",
      livenessSpecName: "LivenessSpecTimeout",
      invariantName: "SafetyInvariantContention",
      propertyName: "LivenessTimeoutRecovery",
      trades: ["t1", "t2"],
      initialSupply: 1,
      maxEpoch: 2,
      maxReorgs: 1,
      checkLiveness: true,
    },
    {
      id: "timeout_t3_s2_e2_r0",
      specFile: "PolicyC_TimeoutAndContention.tla",
      livenessSpecName: "LivenessSpecTimeout",
      invariantName: "SafetyInvariantContention",
      propertyName: "LivenessTimeoutRecovery",
      trades: ["t1", "t2", "t3"],
      initialSupply: 2,
      maxEpoch: 2,
      maxReorgs: 0,
      checkLiveness: false,
    },
    {
      id: "unified_t1_s1_e2_r1",
      specFile: "PolicyC_Unified.tla",
      livenessSpecName: "LivenessSpecUnified",
      invariantName: "SafetyInvariantUnified",
      propertyName: "LivenessUnified",
      trades: ["t1"],
      initialSupply: 1,
      maxEpoch: 2,
      maxReorgs: 1,
      maxTampered: 1,
      maxDups: 1,
      checkLiveness: true,
    },
    {
      id: "unified_t1_s1_e3_r2",
      specFile: "PolicyC_Unified.tla",
      livenessSpecName: "LivenessSpecUnified",
      invariantName: "SafetyInvariantUnified",
      propertyName: "LivenessUnified",
      trades: ["t1"],
      initialSupply: 1,
      maxEpoch: 3,
      maxReorgs: 2,
      maxTampered: 2,
      maxDups: 2,
      checkLiveness: true,
    },
    {
      id: "unified_t2_s1_e2_r0",
      specFile: "PolicyC_Unified.tla",
      livenessSpecName: "LivenessSpecUnified",
      invariantName: "SafetyInvariantUnified",
      propertyName: "LivenessUnified",
      trades: ["t1", "t2"],
      initialSupply: 1,
      maxEpoch: 2,
      maxReorgs: 0,
      maxTampered: 1,
      maxDups: 1,
      checkLiveness: true,
    },
    {
      id: "unified_t2_s1_e2_r1",
      specFile: "PolicyC_Unified.tla",
      livenessSpecName: "LivenessSpecUnified",
      invariantName: "SafetyInvariantUnified",
      propertyName: "LivenessUnified",
      trades: ["t1", "t2"],
      initialSupply: 1,
      maxEpoch: 2,
      maxReorgs: 1,
      maxTampered: 1,
      maxDups: 1,
      checkLiveness: false,
    },
  ];

  const rows = [];
  for (const cfg of matrix) {
    console.log(`[TLC-bench] Running ${cfg.id}...`);
    const r = runScalingCase(javaExe, tlaJar, cfg);
    console.log(
      `[TLC-bench] ${r.id}: passed=${r.passed}, distinct=${r.distinctStates}, generated=${r.statesGenerated}, depth=${r.graphDepth}, time=${r.elapsedMs}ms`
    );
    rows.push(r);
    if (!r.passed) {
      throw new Error(`Multi-trade TLC benchmark failed on ${cfg.id}`);
    }
  }

  fs.writeFileSync(
    path.join(REPORT_DIR, "scaling-benchmark.json"),
    JSON.stringify({ generatedAtIso: new Date().toISOString(), rows }, null, 2) + "\n",
    "utf8"
  );
  console.log("[TLC-bench] Saved artifacts/tlc-reports/scaling-benchmark.json");
}

main();
