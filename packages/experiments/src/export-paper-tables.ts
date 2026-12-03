import fs from "node:fs";
import path from "node:path";
import type { PolicyGasProfile } from "./gas-profiler.js";
import type { FuzzFaultSummary, FuzzPhaseSummary, FuzzPolicySummary } from "./evm-fuzzer.js";
import type { QuorumScalingRow } from "./quorum-benchmark.js";
import type { Rq5ExtensionScenarioResult } from "./rq5-contention-escalation.js";
import type { ExperimentResult } from "./scenarios.js";
import type { StateProofBenchmarkRow } from "./state-proof-benchmark.js";
import type { Rq2AblationRow } from "./rq2-ablation.js";
import type {
  CalibratedRegimeResult,
  LivenessSweepPoint,
  MonteCarloFaultSummary,
  MonteCarloPhaseSummary,
  MonteCarloPolicySummary,
  ParetoDepthPoint,
  Rq5BoundSweepPoint,
} from "./stochastic-sweeps.js";
import { formatPctCi95Tex } from "./stats-ci.js";

export interface PaperExportPayload {
  scenarioResults?: ExperimentResult[];
  gasProfiles: PolicyGasProfile[];
  monteCarlo: MonteCarloPolicySummary[];
  monteCarloPhases?: MonteCarloPhaseSummary[];
  monteCarloFaults?: MonteCarloFaultSummary[];
  paretoPoints: ParetoDepthPoint[];
  livenessSweep: LivenessSweepPoint[];
  rq5BoundSweeps?: Rq5BoundSweepPoint[];
  evmFuzzSummaries?: FuzzPolicySummary[];
  evmFuzzPhases?: FuzzPhaseSummary[];
  evmFuzzFaults?: FuzzFaultSummary[];
  calibratedRegimes?: CalibratedRegimeResult[];
  quorumScalingRows?: QuorumScalingRow[];
  rq5ExtensionScenarios?: Rq5ExtensionScenarioResult[];
  stateProofBenchmarkRows?: StateProofBenchmarkRow[];
  rq2AblationRows?: Rq2AblationRow[];
  tlcScalingRows?: Array<{
    id: string;
    spec?: string;
    tradesCount: number;
    initialSupply?: number | null;
    maxEpoch: number;
    maxReorgs: number;
    distinctStates: number | null;
    statesGenerated: number | null;
    elapsedMs: number;
    passed: boolean;
  }>;
}

function pct(val: number): string {
  return `${(val * 100).toFixed(1)}\\%`;
}

function escTex(s: string): string {
  return s
    .replaceAll("_", "\\_")
    .replaceAll("&", "\\&")
    .replaceAll("->", "__ARROW__")
    .replaceAll("<", "$<$")
    .replaceAll(">", "$>$")
    .replaceAll("__ARROW__", "$\\rightarrow$");
}

function prettyProtoTex(protocolId: string): string {
  switch (protocolId) {
    case "POLICY_A_ORDER_TIME":
      return "Policy~A";
    case "POLICY_B_TRANSFER_RECHECK":
      return "Policy~B";
    case "HTLC_ATOMIC_SWAP":
      return "HTLC";
    case "POLICY_C_VERSIONED_EPOCH":
      return "Policy~C";
    case "MAJORITY_CFT":
      return "Majority CFT";
    case "BFT_SUPERMAJORITY":
      return "BFT Supermaj.";
    default:
      return escTex(protocolId);
  }
}

export function exportCsvAndLatexTables(
  outDir: string,
  data: PaperExportPayload
): { csvPath: string; texPath: string } {
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Tidy CSV across E1-E9 + Gas + TLC with 95% CIs
  const csvRows: string[] = [
    "suite,protocol_or_id,param_name,param_value,safety_pass_rate,safety_ci95_low,safety_ci95_high,liveness_rate,mean_latency_sec,latency_ci95_hw,p95_latency_sec,eth_gas,pol_gas,total_gas",
  ];

  for (const m of data.monteCarlo) {
    csvRows.push(
      [
        "E1_MonteCarlo",
        m.protocol,
        "trials",
        m.trials,
        m.safetyPassRate,
        m.safetyCi95Low,
        m.safetyCi95High,
        m.livenessCompletionRate,
        m.meanSettlementSeconds,
        m.meanLatencyCi95HalfWidth,
        m.p95SettlementSeconds,
        "",
        "",
        "",
      ].join(",")
    );
  }

  for (const p of data.paretoPoints) {
    csvRows.push(
      [
        "E2_FinalityPareto",
        p.protocol,
        "ethFinalityDepth",
        p.ethereumFinalityDepth,
        p.safetyPassRate,
        p.safetyCi95Low,
        p.safetyCi95High,
        1,
        p.meanSettlementSeconds,
        p.meanLatencyCi95HalfWidth,
        p.p95SettlementSeconds,
        "",
        "",
        "",
      ].join(",")
    );
  }

  for (const l of data.livenessSweep) {
    csvRows.push(
      [
        "E3_LivenessSweep",
        l.protocol,
        "silentProb_delayBlk",
        `${l.silentIssuerProbability}|${l.meanIssuerDelayBlocks}`,
        l.postEscalationNativeSafetyRate,
        l.postEscalationNativeSafetyCi95Low,
        l.postEscalationNativeSafetyCi95High,
        l.postEscalationNativeLivenessRate,
        l.meanHoldDurationSeconds,
        l.meanDurationCi95HalfWidth,
        l.livenessCompletionRate,
        "",
        "",
        "",
      ].join(",")
    );
  }

  if (data.rq5BoundSweeps) {
    for (const b of data.rq5BoundSweeps) {
      csvRows.push(
        [
          `E3_Bound_${b.axis}`,
          b.protocol,
          b.paramName,
          b.paramValue,
          b.postEscalationNativeSafetyRate,
          b.postEscalationNativeSafetyCi95Low,
          b.postEscalationNativeSafetyCi95High,
          b.postEscalationNativeLivenessRate,
          b.meanDurationSeconds,
          b.meanDurationCi95HalfWidth,
          b.postEscalationMptLivenessRate,
          "",
          "",
          "",
        ].join(",")
      );
    }
  }

  for (const g of data.gasProfiles) {
    csvRows.push(
      [
        "GasProfile",
        g.policyId,
        "scenario",
        `"${g.scenario}"`,
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        g.ethereumGas,
        g.polygonGas,
        g.totalGas,
      ].join(",")
    );
  }

  if (data.evmFuzzSummaries) {
    for (const f of data.evmFuzzSummaries) {
      csvRows.push(
        [
          "E5_LiveEvmFuzzing",
          f.policyId,
          "trials",
          f.trials,
          f.safetyPassRate,
          f.safetyCi95Low,
          f.safetyCi95High,
          Number(((f.livenessSettledCount + f.safeHoldCount) / f.trials).toFixed(4)),
          "",
          "",
          "",
          "",
          "",
          "",
        ].join(",")
      );
    }
  }

  if (data.calibratedRegimes) {
    for (const reg of data.calibratedRegimes) {
      for (const s of reg.summaries) {
        csvRows.push(
          [
            "E6_TestnetCalibrated",
            s.protocol,
            "regime",
            reg.regimeId,
            s.safetyPassRate,
            s.safetyCi95Low,
            s.safetyCi95High,
            s.livenessCompletionRate,
            s.meanSettlementSeconds,
            s.meanLatencyCi95HalfWidth,
            s.p95SettlementSeconds,
            "",
            "",
            "",
          ].join(",")
        );
      }
    }
  }

  if (data.quorumScalingRows) {
    for (const q of data.quorumScalingRows) {
      csvRows.push(
        [
          "E7_QuorumScaling",
          `${q.model}_${q.t}of${q.n}`,
          "t_of_n",
          `${q.t}/${q.n}`,
          q.byzantineSafetyAt15PctCorrupt,
          q.byzSafety15Ci95Low,
          q.byzSafety15Ci95High,
          q.livenessAt20PctCrash,
          "",
          "",
          "",
          "",
          q.payQuorumGas,
          q.payQuorumGas + q.committeeSetupGas,
        ].join(",")
      );
    }
  }

  if (data.rq5ExtensionScenarios) {
    for (const r of data.rq5ExtensionScenarios) {
      csvRows.push(
        [
          "E8_ContentionEscalation",
          r.scenarioId,
          "total_trades",
          r.totalTrades,
          r.safetyPassed ? 1 : 0,
          "",
          "",
          r.lockedForeverCount === 0 ? 1 : 0,
          "",
          "",
          "",
          "",
          r.escalationGasTotal,
          r.escalationGasTotal,
        ].join(",")
      );
    }
  }

  if (data.stateProofBenchmarkRows) {
    for (const sp of data.stateProofBenchmarkRows) {
      csvRows.push(
        [
          "E9_StateProofBenchmark",
          sp.mechanismId,
          "calldata_bytes",
          sp.calldataBytes,
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          sp.headerSyncGas,
          sp.verifySettleGas,
          sp.totalSingleTxGas,
        ].join(",")
      );
    }
  }

  if (data.rq2AblationRows) {
    for (const ab of data.rq2AblationRows) {
      csvRows.push(
        [
          "E10_Rq2Ablation",
          ab.caseId,
          "target_and_ablated_requirement",
          `"${ab.targetOutcome}:${ab.ablatedRequirement}"`,
          ab.safetyPreserved ? 1 : 0,
          ab.onChainRejected ? 1 : 0,
          ab.runtimeAction === "HOLD_REVIEW" || ab.isControl ? 1 : 0,
          ab.isControl ? 1 : 0,
          "",
          "",
          "",
          ab.ethGasUsed,
          ab.polGasUsed,
          ab.ethGasUsed + ab.polGasUsed,
        ].join(",")
      );
    }
  }

  if (data.monteCarloPhases) {
    for (const mp of data.monteCarloPhases) {
      csvRows.push(
        [
          "E1_MonteCarloPhase",
          `${mp.protocol}_${mp.phase}`,
          "timing_phase",
          mp.phase,
          mp.safetyPassRate,
          mp.safetyCi95Low,
          mp.safetyCi95High,
          mp.livenessCompletionRate,
          mp.meanSettlementSeconds,
          mp.meanLatencyCi95HalfWidth,
          mp.p95SettlementSeconds,
          "",
          "",
          "",
        ].join(",")
      );
    }
  }

  if (data.evmFuzzPhases) {
    for (const fp of data.evmFuzzPhases) {
      csvRows.push(
        [
          "E5_LiveEvmFuzzPhase",
          `${fp.policyId}_${fp.phase}`,
          "timing_phase",
          fp.phase,
          fp.safetyPassRate,
          fp.safetyCi95Low,
          fp.safetyCi95High,
          fp.trials > 0
            ? Number(((fp.livenessSettledCount + fp.safeHoldCount) / fp.trials).toFixed(4))
            : 1,
          "",
          "",
          "",
          "",
          "",
          "",
        ].join(",")
      );
    }
  }

  if (data.monteCarloFaults) {
    for (const mf of data.monteCarloFaults) {
      csvRows.push(
        [
          "E1_MonteCarloRq4Fault",
          `${mf.protocol}_${mf.faultClass}`,
          "rq4_fault_class",
          mf.faultClass,
          mf.safetyPassRate,
          mf.safetyCi95Low,
          mf.safetyCi95High,
          mf.livenessCompletionRate,
          "",
          "",
          "",
          mf.s1ViolationRate,
          mf.s2ViolationRate,
          mf.s3ViolationRate,
        ].join(",")
      );
    }
  }

  if (data.evmFuzzFaults) {
    for (const ff of data.evmFuzzFaults) {
      csvRows.push(
        [
          "E5_LiveEvmFuzzRq4Fault",
          `${ff.policyId}_${ff.faultClass}`,
          "rq4_fault_class",
          ff.faultClass,
          ff.safetyPassRate,
          ff.safetyCi95Low,
          ff.safetyCi95High,
          ff.trials > 0
            ? Number(((ff.livenessSettledCount + ff.safeHoldCount) / ff.trials).toFixed(4))
            : 1,
          "",
          "",
          "",
          ff.s1Violations,
          ff.s2Violations,
          ff.s3Violations,
        ].join(",")
      );
    }
  }

  if (data.scenarioResults) {
    for (const sr of data.scenarioResults) {
      csvRows.push(
        [
          "RQ3_ScenarioMatrix",
          sr.policyId,
          "scenario",
          `"${sr.scenarioId}:${sr.escrowOutcome}"`,
          sr.safetyPassed ? 1 : 0,
          "",
          "",
          sr.livenessResolved ? 1 : 0,
          "",
          "",
          "",
          "",
          "",
          "",
        ].join(",")
      );
    }
  }

  const csvPath = path.join(outDir, "results.csv");
  fs.writeFileSync(csvPath, csvRows.join("\n") + "\n", "utf8");

  // 2. Camera-Ready IEEEtran booktabs LaTeX Tables with 95% Confidence Intervals
  const tex: string[] = [
    "% Auto-generated IEEEtran Tables with 95% Wilson & Mean Confidence Intervals",
    "% Requires \\usepackage{booktabs} in the manuscript preamble.",
    `% Generated: ${new Date().toISOString()}`,
    "",
  ];

  if (data.tlcScalingRows && data.tlcScalingRows.length > 0) {
    tex.push(
      "\\begin{table}[t]",
      "\\centering",
      "\\caption{TLC Model-Checking Scaling Across Multi-Trade, Timeout-Contention, and Unified Models}",
      "\\label{tab:tlc-scaling}",
      "\\begin{tabular}{lrrrrr}",
      "\\toprule",
      "Config & Trades & $E_{\\max}$ & $R_{\\max}$ & Distinct States & Time (ms) \\\\",
      "\\midrule",
      ...data.tlcScalingRows.map(
        (r) =>
          `${escTex(r.id)} & ${r.tradesCount} & ${r.maxEpoch} & ${r.maxReorgs} & ${(r.distinctStates ?? 0).toLocaleString()} & ${r.elapsedMs.toLocaleString()} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table}",
      ""
    );
  }

  tex.push(
    "\\begin{table}[t]",
    "\\centering",
    "\\caption{EVM Gas Overhead Comparison (Ethereum + Polygon PoS)}",
    "\\label{tab:gas-overhead}",
    "\\begin{tabular}{llrrr}",
    "\\toprule",
    "Policy & Scenario & ETH Gas & POL Gas & Total Gas \\\\",
    "\\midrule",
    ...data.gasProfiles.map(
      (g) =>
        `${prettyProtoTex(g.policyId)} & ${escTex(g.scenario)} & ${g.ethereumGas.toLocaleString()} & ${g.polygonGas.toLocaleString()} & ${g.totalGas.toLocaleString()} \\\\`
    ),
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table}",
    "",
    "\\begin{table*}[t]",
    "\\centering",
    "\\caption{Monte-Carlo Adversarial Fault Injection ($N=1{,}000$ Trials/Policy): Safety Pass [95\\% Wilson CI], Per-Invariant Breakdown, and Latency}",
    "\\label{tab:monte-carlo}",
    "\\begin{tabular}{lrrrrrrr}",
    "\\toprule",
    "Protocol & Safety Pass [95\\% CI] & $S_1$ & $S_2$ & $S_3$ & $S_4$ & Mean Latency ($\\pm$95\\% CI, s) & $p_{95}$ (s) \\\\",
    "\\midrule",
    ...data.monteCarlo.map(
      (m) =>
        `${prettyProtoTex(m.protocol)} & ${formatPctCi95Tex(m.safetyPassRate, m.safetyCi95Low, m.safetyCi95High)} & ${pct(m.s1ViolationRate)} & ${pct(m.s2ViolationRate)} & ${pct(m.s3ViolationRate)} & ${pct(m.s4ViolationRate)} & $${m.meanSettlementSeconds.toFixed(1)} \\pm ${m.meanLatencyCi95HalfWidth.toFixed(1)}$ & ${m.p95SettlementSeconds.toFixed(1)} \\\\`
    ),
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table*}",
    "",
    "\\begin{table}[t]",
    "\\centering",
    "\\caption{Finality Depth Sweep ($k_{\\text{ETH}}$) Under Policy~C vs.~Policy~B ($N=500$/Point)}",
    "\\label{tab:pareto-finality}",
    "\\begin{tabular}{rlrrr}",
    "\\toprule",
    "$k_{\\text{ETH}}$ & Policy & Safety Pass [95\\% CI] & Reorg Fail & Mean Latency (s) \\\\",
    "\\midrule",
    ...data.paretoPoints.map(
      (p) =>
        `${p.ethereumFinalityDepth} & ${prettyProtoTex(p.protocol)} & ${formatPctCi95Tex(p.safetyPassRate, p.safetyCi95Low, p.safetyCi95High)} & ${pct(p.reorgViolationRate)} & $${p.meanSettlementSeconds.toFixed(1)} \\pm ${p.meanLatencyCi95HalfWidth.toFixed(1)}$ \\\\`
    ),
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table}",
    "",
    "\\begin{table*}[t]",
    "\\centering",
    "\\caption{Per-Policy Operational Conditions, Chain/Messaging Bounds, and Liveness Failure Modes (RQ5 Synthesis)}",
    "\\label{tab:rq5-conditions}",
    "\\begin{tabular}{llllll}",
    "\\toprule",
    "Protocol & Issuer / Seller Condition & Chain \\& Timeout Bound & Messaging / Relayer & Offline / Premature Mode & Verified E3/E8 Outcome \\\\",
    "\\midrule",
    "Policy~A & Seller L1 tx; ignores $S_4$ revoke & Needs $k_{\\text{ETH}}$; $T_{\\text{hold}}\\le 18\\Rightarrow S_3$ & Live \\texttt{onlyGuard}; zero drop & Deadlock at $p_{\\text{crash}}{=}100\\%$; $S_2/S_4$ & $0\\%\\text{--}53.8\\%$ native; $100\\%$ MPT \\\\",
    "Policy~B & Live KYC stable until $k_{\\text{POL}}$ settle & Uncoord.~$T_{\\text{hold}}\\le 18\\Rightarrow S_3$; churn & Ordered relay + live Guard & Guard lockup; post-commit $S_3$ & $0\\%\\text{--}47.0\\%$ native; $S_3$ fail in E8 \\\\",
    "HTLC & Pre-secret KYC lock ($S_2/S_4$) & Needs $T_{\\text{lock}} > k_{\\text{ETH}} + \\Delta_{\\text{tx}}$ & Preimage relay before $T_{\\text{lock}}$ & Delay/crash/drop $\\Rightarrow S_1{+}S_3$ & $100\\%$ term., $6.0\\%\\text{--}53.6\\%$ safe \\\\",
    "Policy~C & Live issuer $\\lor$ L1 timeout expiry & $k_{\\text{ETH}},k_{\\text{POL}}$; $T_{\\text{hold}}>k_{\\text{ETH}}{+}k_{\\text{POL}}$ & Eventual $\\lor$ perm.~MPT/ZK & Safe \\texttt{HOLD}; defers $T_{\\text{hold}}\\le 18$ & $100\\%$ safe \\& $100\\%$ settled (E3/E8) \\\\",
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table*}",
    "",
    "\\begin{table*}[t]",
    "\\centering",
    "\\caption{Multi-Policy Bounded-Hold Liveness vs.~Silent Issuer \\& Mean Issuer Delay ($T_{\\text{hold}}=20$, E3, RQ5)}",
    "\\label{tab:liveness-sweep}",
    "\\begin{tabular}{llrrrrr}",
    "\\toprule",
    "Silent / Delay & Protocol & Pre-Esc.~Safety [95\\% CI] & Pre-Esc.~Settled & Native Post-Esc.~(Live / Safe) & MPT Post-Esc. & Mean Dur.~(s) \\\\",
    "\\midrule",
    ...data.livenessSweep.map(
      (l) =>
        `${pct(l.silentIssuerProbability)} / ${l.meanIssuerDelayBlocks}~blk & ${prettyProtoTex(l.protocol)} & ${formatPctCi95Tex(l.safetyPassRate, l.safetyCi95Low, l.safetyCi95High)} & ${pct(l.livenessCompletionRate)} & ${pct(l.postEscalationNativeLivenessRate)} / ${pct(l.postEscalationNativeSafetyRate)} & ${pct(l.postEscalationMptLivenessRate)} & $${l.meanHoldDurationSeconds.toFixed(1)} \\pm ${l.meanDurationCi95HalfWidth.toFixed(1)}$ \\\\`
    ),
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table*}",
    "",
    ...(data.rq5BoundSweeps && data.rq5BoundSweeps.length > 0
      ? [
          "\\begin{table*}[t]",
          "\\centering",
          "\\caption{RQ5 Chain \\& Messaging Bound Sweeps: Timeout vs.~Finality Lag ($k_{\\text{ETH}}{+}k_{\\text{POL}}=18$), Message Loss, and Guard Crash (E3)}",
          "\\label{tab:rq5-bound-sweeps}",
          "\\begin{tabular}{llrrrrrl}",
          "\\toprule",
          "Bound Sweep & Protocol & Pre-Esc.~Settled & Within $T_{\\text{hold}}$ & Native Post~(Live / Safe) & MPT Post & Defer & Violated ($S_1/S_2/S_3/S_4$) \\\\",
          "\\midrule",
          ...data.rq5BoundSweeps.map((b) => {
            const pLbl =
              b.axis === "TIMEOUT_VS_FINALITY"
                ? `$T_{\\text{hold}}=${b.paramValue}${b.prematureTimeoutRegion ? "\\le 18" : ">18"}$`
                : b.axis === "MESSAGE_DROP"
                ? `$p_{\\text{drop}}=${pct(b.paramValue)}$`
                : `$p_{\\text{crash}}=${pct(b.paramValue)}$`;
            const vStr = `${(b.s1ViolationRate * 100).toFixed(0)}/${(b.s2ViolationRate * 100).toFixed(0)}/${(b.s3ViolationRate * 100).toFixed(0)}/${(b.s4ViolationRate * 100).toFixed(0)}\\%`;
            return `${pLbl} & ${prettyProtoTex(b.protocol)} & ${pct(b.preEscalationLivenessRate)} & ${pct(b.withinHoldWindowRate)} & ${pct(b.postEscalationNativeLivenessRate)} / ${pct(b.postEscalationNativeSafetyRate)} & ${pct(b.postEscalationMptLivenessRate)} & ${pct(b.prematureDeferredRate)} & ${vStr} \\\\`;
          }),
          "\\bottomrule",
          "\\end{tabular}",
          "\\end{table*}",
          "",
        ]
      : []),
  );

  if (data.evmFuzzSummaries && data.evmFuzzSummaries.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{Live Dual-EVM Property-Based Fuzzing Conformance ($N=60$ Randomized Traces/Policy, $180$ Total)}",
      "\\label{tab:evm-fuzz}",
      "\\begin{tabular}{lrrrrrrrr}",
      "\\toprule",
      "Policy & Trials & Safety Pass [95\\% CI] & $S_2$ & $S_3$ & $S_4$ & Reorgs & Forged Rej. & Time (ms) \\\\",
      "\\midrule",
      ...data.evmFuzzSummaries.map(
        (f) =>
          `${prettyProtoTex(f.policyId)} & ${f.trials} & ${formatPctCi95Tex(f.safetyPassRate, f.safetyCi95Low, f.safetyCi95High)} & ${f.s2Violations} & ${f.s3Violations} & ${f.s4Violations} & ${f.reorgsExecuted} & ${f.forgedRejectedCount} & ${f.durationMs.toLocaleString()} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.calibratedRegimes && data.calibratedRegimes.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{Empirically Calibrated Sepolia $\\leftrightarrow$ Polygon Amoy Finality Regimes (Policy~C vs.~Policy~B)}",
      "\\label{tab:testnet-calibrated}",
      "\\begin{tabular}{lrrrrrr}",
      "\\toprule",
      "Regime & $k_{\\text{ETH}}$ & $k_{\\text{POL}}$ & Policy~C Safety [95\\% CI] & Policy~B Safety & Policy~C Mean ($\\pm$95\\% CI, s) & $p_{95}$ (s) \\\\",
      "\\midrule",
      ...data.calibratedRegimes.map((reg) => {
        const polC = reg.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
        const polB = reg.summaries.find((s) => s.protocol === "POLICY_B_TRANSFER_RECHECK")!;
        return `${escTex(reg.regimeId)} & ${reg.ethereumFinalityDepth} & ${reg.polygonFinalityDepth} & ${formatPctCi95Tex(polC.safetyPassRate, polC.safetyCi95Low, polC.safetyCi95High)} & ${pct(polB.safetyPassRate)} & $${polC.meanSettlementSeconds.toFixed(1)} \\pm ${polC.meanLatencyCi95HalfWidth.toFixed(1)}$ & ${polC.p95SettlementSeconds.toFixed(1)} \\\\`;
      }),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.quorumScalingRows && data.quorumScalingRows.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{Threshold Quorum ($t$-of-$n$) ECDSA Verification Gas Scaling vs.~Fault Tolerance (E7)}",
      "\\label{tab:quorum-scaling}",
      "\\begin{tabular}{lrrrrrrr}",
      "\\toprule",
      "Model & $t$-of-$n$ & Setup Gas & Pay Gas & $\\Delta$Gas/Sig & Live(20\\%) [95\\% CI] & ByzSafe(15\\%) [95\\% CI] \\\\",
      "\\midrule",
      ...data.quorumScalingRows.map(
        (q) =>
          `${prettyProtoTex(q.model)} & ${q.t}-of-${q.n} & ${q.committeeSetupGas.toLocaleString()} & ${q.payQuorumGas.toLocaleString()} & ${q.marginalPayGasPerAddedSigner ?? "-"} & ${formatPctCi95Tex(q.livenessAt20PctCrash, q.liveness20Ci95Low, q.liveness20Ci95High)} & ${formatPctCi95Tex(q.byzantineSafetyAt15PctCorrupt, q.byzSafety15Ci95Low, q.byzSafety15Ci95High)} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.rq5ExtensionScenarios && data.rq5ExtensionScenarios.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{RQ5 Extension: Live Multi-Policy Hold-Timeout, Contention, Premature-Timeout, Guard-Crash, and Message-Drop Matrix (E8)}",
      "\\label{tab:rq5-extension}",
      "\\begin{tabular}{llrrrrrl}",
      "\\toprule",
      "Regime & Protocol & Trades & Paid/Ref. & Pre-Esc.~Lock & Forever Lock & MPT Recov. & Safety (Viol.) \\\\",
      "\\midrule",
      ...data.rq5ExtensionScenarios.map(
        (r) =>
          `${escTex(r.regime)} & ${prettyProtoTex(r.policyId)} & ${r.totalTrades} & ${r.paidCount}/${r.refundedCount} & ${r.preEscalationLockedCount} & ${r.lockedForeverCount} & ${r.custodianRecoveries} & ${r.safetyPassed ? "PASS" : `FAIL (${escTex(r.violatedInvariants.join(","))})`} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.stateProofBenchmarkRows && data.stateProofBenchmarkRows.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{Cross-Chain Commit Verification Overhead: Witness Quorums vs.~L1 EIP-1186 MPT vs.~BN254 ZK-SNARK (E9)}",
      "\\label{tab:state-proof-benchmark}",
      "\\begin{tabular}{llrrrrr}",
      "\\toprule",
      "Mechanism & Trust Model & Header Sync & Verify+Settle & Total (1-tx) & Batch-16 Amort. & Calldata (B) \\\\",
      "\\midrule",
      ...data.stateProofBenchmarkRows.map(
        (sp) =>
          `${escTex(sp.label)} & ${escTex(sp.trustModel)} & ${sp.headerSyncGas.toLocaleString()} & ${sp.verifySettleGas.toLocaleString()} & ${sp.totalSingleTxGas.toLocaleString()} & ${sp.amortizedBatch16Gas.toLocaleString()} & ${sp.calldataBytes.toLocaleString()} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.rq2AblationRows && data.rq2AblationRows.length > 0) {
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{RQ2 Evidence-Component Ablation Matrix Across PAY, REFUND, and HOLD Paths (E10)}",
      "\\label{tab:rq2-ablation}",
      "\\begin{tabular}{lllll}",
      "\\toprule",
      "Case ID & Path & Falsified / Omitted RQ2 Requirement & On-Chain Result & Runtime Action \\\\",
      "\\midrule",
      ...data.rq2AblationRows.map(
        (ab) =>
          `${escTex(ab.caseId)} & ${ab.targetOutcome} & ${escTex(ab.ablatedRequirement)} & ${
            ab.onChainRejected ? `REVERT (${escTex(ab.onChainEscrowState)})` : escTex(ab.onChainEscrowState)
          } & ${escTex(ab.runtimeAction)} \\\\`
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.monteCarloPhases && data.evmFuzzPhases && data.monteCarloPhases.length > 0 && data.evmFuzzPhases.length > 0) {
    const phaseMap: Array<{ mc: string; fuzz: string; label: string }> = [
      { mc: "NONE", fuzz: "NONE", label: "No Revocation" },
      { mc: "PRE_COMMIT", fuzz: "PRE_COMMIT", label: "Pre-Commit" },
      { mc: "UNFINALIZED", fuzz: "UNFINALIZED_WINDOW", label: "Unfinalized Window" },
      { mc: "POST_FINALITY", fuzz: "POST_COMMIT", label: "Post-Commit" },
    ];
    const pols = [
      "POLICY_A_ORDER_TIME",
      "POLICY_B_TRANSFER_RECHECK",
      "POLICY_C_VERSIONED_EPOCH",
    ];
    const fmtViol = (s2: number, s3: number, s4: number, countIsRate: boolean): string => {
      const parts: string[] = [];
      const f = (v: number) => (countIsRate ? `${(v * 100).toFixed(1)}\\%` : `${v}`);
      if (s2 > 0) parts.push(`$S_2$:${f(s2)}`);
      if (s3 > 0) parts.push(`$S_3$:${f(s3)}`);
      if (s4 > 0) parts.push(`$S_4$:${f(s4)}`);
      return parts.length > 0 ? parts.join(", ") : "-";
    };

    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{RQ3 Revocation-Timing Stratification Across Policies~A, B, and~C (E1 Monte-Carlo \\& E5 Live Dual-EVM Fuzzing)}",
      "\\label{tab:rq3-phase-matrix}",
      "\\begin{tabular}{llrrrrll}",
      "\\toprule",
      "Phase & Policy & E1 $N$ & E1 Safety [95\\% CI] & E5 $N$ & E5 Safety [95\\% CI] & E1 Violations & E5 Violations \\\\",
      "\\midrule",
      ...phaseMap.flatMap((pm) =>
        pols.map((pid) => {
          const mcRow = data.monteCarloPhases!.find((x) => x.protocol === pid && x.phase === pm.mc)!;
          const fzRow = data.evmFuzzPhases!.find((x) => x.policyId === pid && x.phase === pm.fuzz)!;
          return `${pm.label} & ${prettyProtoTex(pid)} & ${mcRow.trials} & ${formatPctCi95Tex(mcRow.safetyPassRate, mcRow.safetyCi95Low, mcRow.safetyCi95High)} & ${fzRow.trials} & ${formatPctCi95Tex(fzRow.safetyPassRate, fzRow.safetyCi95Low, fzRow.safetyCi95High)} & ${fmtViol(mcRow.s2ViolationRate, mcRow.s3ViolationRate, mcRow.s4ViolationRate, true)} & ${fmtViol(fzRow.s2Violations, fzRow.s3Violations, fzRow.s4Violations, false)} \\\\`;
        })
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.scenarioResults && data.scenarioResults.length > 0) {
    const scenIds = Array.from(new Set(data.scenarioResults.map((r) => r.scenarioId)));
    const fmtCell = (r: ExperimentResult): string => {
      if (r.safetyPassed) return `${r.escrowOutcome} (PASS)`;
      const shortV = r.violatedSafety.map((v) => v.split("_")[0]).join(",");
      return `${r.escrowOutcome} (${shortV} Fail)`;
    };
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      `\\caption{RQ3 \\& RQ4 Controlled Three-Policy Boundary Scenarios on Live Dual EVMs (${data.scenarioResults.length} Runs)}`,
      "\\label{tab:rq3-scenarios}",
      "\\begin{tabular}{llll}",
      "\\toprule",
      "Scenario / Mid-Transfer Regime & Policy~A (Order-Time) & Policy~B (Live Re-Check) & Policy~C (Versioned Epoch) \\\\",
      "\\midrule",
      ...scenIds.map((sid) => {
        const rowsForScen = data.scenarioResults!.filter((r) => r.scenarioId === sid);
        const name = escTex(rowsForScen[0].scenarioName.replace("→", "->"));
        const pA = rowsForScen.find((r) => r.policyId === "POLICY_A_ORDER_TIME")!;
        const pB = rowsForScen.find((r) => r.policyId === "POLICY_B_TRANSFER_RECHECK")!;
        const pC = rowsForScen.find((r) => r.policyId === "POLICY_C_VERSIONED_EPOCH")!;
        return `${name} & ${fmtCell(pA)} & ${fmtCell(pB)} & ${fmtCell(pC)} \\\\`;
      }),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  if (data.monteCarloFaults && data.evmFuzzFaults && data.monteCarloFaults.length > 0 && data.evmFuzzFaults.length > 0) {
    const faultMap: Array<{ id: string; label: string }> = [
      { id: "CLEAN_IN_ORDER", label: "Clean / In-Order" },
      { id: "DELAYED_REORDERED", label: "Delayed / Reordered" },
      { id: "DUPLICATE_REPLAY", label: "Duplicate Replay" },
      { id: "ETH_REORG", label: "Ethereum L1 Reorg" },
      { id: "POLYGON_REORG", label: "Polygon PoS Reorg" },
    ];
    const protos = [
      "POLICY_A_ORDER_TIME",
      "POLICY_B_TRANSFER_RECHECK",
      "POLICY_C_VERSIONED_EPOCH",
      "HTLC_ATOMIC_SWAP",
    ];
    const fmtS123 = (s1: number, s2: number, s3: number, isRate: boolean): string => {
      const f = (v: number) => (isRate ? `${(v * 100).toFixed(1)}\\%` : `${v}`);
      return `${f(s1)} / ${f(s2)} / ${f(s3)}`;
    };
    tex.push(
      "\\begin{table*}[t]",
      "\\centering",
      "\\caption{RQ4 Channel-Fault Stratification Separating Double-Pay ($S_1$), Unfinalized Pay ($S_2$), and Post-Ownership Refund ($S_3$) (E1 \\& E5)}",
      "\\label{tab:rq4-fault-matrix}",
      "\\begin{tabular}{llrrrlrl}",
      "\\toprule",
      "Channel Fault Regime & Protocol & E1 $N$ & E1 Safety [95\\% CI] & E1 $S_1/S_2/S_3$ & E5 $N$ & E5 Safety [95\\% CI] & E5 $S_1/S_2/S_3$ \\\\",
      "\\midrule",
      ...faultMap.flatMap((fm) =>
        protos.map((pid) => {
          const mcRow = data.monteCarloFaults!.find(
            (x) => x.protocol === pid && x.faultClass === fm.id
          )!;
          const fzRow = data.evmFuzzFaults!.find(
            (x) => x.policyId === pid && x.faultClass === fm.id
          );
          const e5N = fzRow ? String(fzRow.trials) : "-";
          const e5Pass = fzRow
            ? formatPctCi95Tex(fzRow.safetyPassRate, fzRow.safetyCi95Low, fzRow.safetyCi95High)
            : "Timelock~N/A";
          const e5Err = fzRow
            ? fmtS123(fzRow.s1Violations, fzRow.s2Violations, fzRow.s3Violations, false)
            : "-";
          return `${fm.label} & ${prettyProtoTex(pid)} & ${mcRow.trials} & ${formatPctCi95Tex(mcRow.safetyPassRate, mcRow.safetyCi95Low, mcRow.safetyCi95High)} & ${fmtS123(mcRow.s1ViolationRate, mcRow.s2ViolationRate, mcRow.s3ViolationRate, true)} & ${e5N} & ${e5Pass} & ${e5Err} \\\\`;
        })
      ),
      "\\bottomrule",
      "\\end{tabular}",
      "\\end{table*}",
      ""
    );
  }

  const texPath = path.join(outDir, "latex-tables.tex");
  fs.writeFileSync(texPath, tex.join("\n"), "utf8");
  return { csvPath, texPath };
}
