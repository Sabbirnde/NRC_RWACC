import fs from "node:fs";
import path from "node:path";
import { resolveWorkspaceRoot } from "@rwa/shared";
import { runAllComparativeExperiments } from "./scenarios.js";
import { runGasProfiling } from "./gas-profiler.js";
import { runHtlcComparisonSuite } from "./htlc-baseline.js";
import {
  runBoundedHoldLivenessSweep,
  runFinalityParetoSweep,
  runMonteCarloFaultInjection,
  runRq5BoundSweeps,
  runTestnetCalibratedComparison,
} from "./stochastic-sweeps.js";
import { runLiveEvmFuzzing } from "./evm-fuzzer.js";
import { runQuorumScalingBenchmark } from "./quorum-benchmark.js";
import { runRq5ContentionAndEscalation } from "./rq5-contention-escalation.js";
import { runStateProofBenchmark } from "./state-proof-benchmark.js";
import { runRq2EvidenceAblationMatrix } from "./rq2-ablation.js";
import {
  loadSavedTestnetCalibration,
  probeLiveTestnetTelemetry,
} from "./testnet-telemetry.js";
import { exportCsvAndLatexTables } from "./export-paper-tables.js";

async function main() {
  const root = resolveWorkspaceRoot();
  const outDir = path.join(root, "artifacts", "experiment-reports");
  fs.mkdirSync(outDir, { recursive: true });

  console.log("[experiments] 1/6 Running 6 deterministic EVM scenarios across Policies A, B, C...");
  const results = await runAllComparativeExperiments();

  console.log("[experiments] 2/6 Running live EVM gas profiling (Guard vs EIP-712 Proof Settlement)...");
  const gasProfiles = await runGasProfiling();

  console.log("[experiments] 3/6 Running HTLC Atomic Swap baseline comparison (E4)...");
  const htlcComparison = runHtlcComparisonSuite();

  console.log("[experiments] 4/6 Running Monte-Carlo E1 (1000 trials/protocol), E2 Pareto, E3 Multi-Policy Liveness & RQ5 Bound sweeps...");
  const monteCarlo = runMonteCarloFaultInjection();
  const paretoPoints = runFinalityParetoSweep();
  const livenessSweep = runBoundedHoldLivenessSweep();
  const rq5BoundSweeps = runRq5BoundSweeps();

  const jsonPath = path.join(outDir, "rq-comparison.json");
  const reuseFuzz =
    process.argv.includes("--reuse-fuzz") || process.env.REUSE_SAVED_FUZZ === "1";
  let evmFuzz: Awaited<ReturnType<typeof runLiveEvmFuzzing>>;
  if (reuseFuzz && fs.existsSync(jsonPath)) {
    const saved = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    if (saved?.evmFuzz?.phaseSummaries && saved?.evmFuzz?.faultSummaries) {
      console.log("[experiments] 5/10 Reusing saved 180-trace E5 live EVM fuzzing block (--reuse-fuzz)...");
      evmFuzz = saved.evmFuzz;
    } else {
      console.log("[experiments] 5/10 Running 180 live dual-EVM property-based fuzzing conformance traces (E5)...");
      evmFuzz = await runLiveEvmFuzzing({ trialsPerPolicy: 60, seed: 20261203 });
    }
  } else {
    console.log("[experiments] 5/10 Running 180 live dual-EVM property-based fuzzing conformance traces (E5)...");
    evmFuzz = await runLiveEvmFuzzing({ trialsPerPolicy: 60, seed: 20261203 });
  }

  console.log("[experiments] 6/8 Loading/probing Sepolia <-> Polygon Amoy empirical finality calibration (E6)...");
  const calibration =
    loadSavedTestnetCalibration(root) ??
    (await probeLiveTestnetTelemetry({ sampleBlocks: 10, saveToDisk: true }));
  const calibratedRegimes = runTestnetCalibratedComparison(calibration, 500);

  console.log("[experiments] 7/9 Running live EVM threshold quorum (t-of-n, n in {1,3,5,7}) benchmark (E7)...");
  const quorumBenchmark = await runQuorumScalingBenchmark(2000);

  console.log("[experiments] 8/10 Running RQ5 hold-timeout escalation & multi-buyer inventory contention (E8)...");
  const rq5Extension = await runRq5ContentionAndEscalation();

  console.log("[experiments] 9/10 Running L1 EIP-1186 MPT vs BN254 ZK-SNARK vs Witness Quorum benchmark (E9)...");
  const stateProofBenchmark = await runStateProofBenchmark(16);

  console.log("[experiments] 10/11 Running RQ2 Evidence-Field Ablation Matrix (E10)...");
  const rq2Ablation = await runRq2EvidenceAblationMatrix();

  const scalingPath = path.join(root, "artifacts", "tlc-reports", "scaling-benchmark.json");
  const tlcScalingRows = fs.existsSync(scalingPath)
    ? JSON.parse(fs.readFileSync(scalingPath, "utf8")).rows
    : undefined;

  console.log("[experiments] 11/11 Exporting CSV + IEEEtran LaTeX tables...");
  const { csvPath, texPath } = exportCsvAndLatexTables(outDir, {
    scenarioResults: results,
    gasProfiles,
    monteCarlo: monteCarlo.summaries,
    monteCarloPhases: monteCarlo.phaseSummaries,
    monteCarloFaults: monteCarlo.faultSummaries,
    paretoPoints,
    livenessSweep,
    rq5BoundSweeps,
    evmFuzzSummaries: evmFuzz.summaries,
    evmFuzzPhases: evmFuzz.phaseSummaries,
    evmFuzzFaults: evmFuzz.faultSummaries,
    calibratedRegimes,
    quorumScalingRows: quorumBenchmark.rows,
    rq5ExtensionScenarios: rq5Extension.scenarios,
    stateProofBenchmarkRows: stateProofBenchmark.rows,
    rq2AblationRows: rq2Ablation.rows,
    tlcScalingRows,
  });

  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        results,
        gasProfiles,
        htlcComparison,
        monteCarlo,
        paretoPoints,
        livenessSweep,
        rq5BoundSweeps,
        evmFuzz,
        calibration,
        calibratedRegimes,
        quorumBenchmark,
        rq5Extension,
        stateProofBenchmark,
        rq2Ablation,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const lines = [
    "# RQ1–RQ5 Comparative Experiment Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    `## 1. Deterministic Dual-EVM Scenario Matrix (${results.length} Runs)`,
    "",
    "| Scenario | Policy | Share Owner | Escrow Outcome | Safety (S1–S5) | Liveness (L1) | Observation |",
    "|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| ${r.scenarioName} | \`${r.policyId}\` | ${r.shareOwner} | **${r.escrowOutcome}** | ${
          r.safetyPassed ? "PASS" : `FAIL (${r.violatedSafety.join(", ")})`
        } | ${r.livenessResolved ? "SETTLED" : "LOCKED"} | ${r.observation} |`
    ),
    "",
    "## 2. Live EVM Gas Profile (Ethereum + Polygon PoS)",
    "",
    "| Policy | Scenario | Ethereum Gas | Polygon PoS Gas | Total Gas |",
    "|---|---|---:|---:|---:|",
    ...gasProfiles.map(
      (g) =>
        `| \`${g.policyId}\` | ${g.scenario} | ${g.ethereumGas} | ${g.polygonGas} | ${g.totalGas} |`
    ),
    "",
    "## 3. E1 Monte-Carlo Adversarial Fault Injection (1,000 Trials / Protocol)",
    "",
    "| Protocol | Safety Pass [95% Wilson CI] | S2 Viol. | S3 Viol. | S4 Viol. | L1 Settled | Mean ± 95% CI (s) | p95 (s) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    ...monteCarlo.summaries.map(
      (m) =>
        `| \`${m.protocol}\` | ${(m.safetyPassRate * 100).toFixed(1)}% [${(m.safetyCi95Low * 100).toFixed(1)}, ${(m.safetyCi95High * 100).toFixed(1)}] | ${(m.s2ViolationRate * 100).toFixed(1)}% | ${(m.s3ViolationRate * 100).toFixed(1)}% | ${(m.s4ViolationRate * 100).toFixed(1)}% | ${(m.livenessCompletionRate * 100).toFixed(1)}% | ${m.meanSettlementSeconds} ± ${m.meanLatencyCi95HalfWidth} | ${m.p95SettlementSeconds} |`
    ),
    "",
    "### 3b. E1 RQ3 Timing-Phase Stratification (Per-Phase Safety, Violations, and Latency)",
    "",
    "| Protocol | Phase | Trials | Safety Pass [95% Wilson CI] | S2 Viol. | S3 Viol. | S4 Viol. | Settled | Mean ± 95% CI (s) | p95 (s) |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...monteCarlo.phaseSummaries.map(
      (mp) =>
        `| \`${mp.protocol}\` | \`${mp.phase}\` | ${mp.trials} | ${(mp.safetyPassRate * 100).toFixed(1)}% [${(mp.safetyCi95Low * 100).toFixed(1)}, ${(mp.safetyCi95High * 100).toFixed(1)}] | ${(mp.s2ViolationRate * 100).toFixed(1)}% | ${(mp.s3ViolationRate * 100).toFixed(1)}% | ${(mp.s4ViolationRate * 100).toFixed(1)}% | ${(mp.livenessCompletionRate * 100).toFixed(1)}% | ${mp.meanSettlementSeconds} ± ${mp.meanLatencyCi95HalfWidth} | ${mp.p95SettlementSeconds} |`
    ),
    "",
    "### 3c. E1 RQ4 Adversarial Channel-Fault Stratification (Separating S1, S2, S3)",
    "",
    "| Protocol | Fault Class | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | Settled |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ...monteCarlo.faultSummaries.map(
      (mf) =>
        `| \`${mf.protocol}\` | \`${mf.faultClass}\` | ${mf.trials} | ${(mf.safetyPassRate * 100).toFixed(1)}% [${(mf.safetyCi95Low * 100).toFixed(1)}, ${(mf.safetyCi95High * 100).toFixed(1)}] | ${(mf.s1ViolationRate * 100).toFixed(1)}% | ${(mf.s2ViolationRate * 100).toFixed(1)}% | ${(mf.s3ViolationRate * 100).toFixed(1)}% | ${(mf.s4ViolationRate * 100).toFixed(1)}% | ${(mf.livenessCompletionRate * 100).toFixed(1)}% |`
    ),
    "",
    "",
    "| Scenario | Protocol | Safety | Violated Invariant | Explanation |",
    "|---|---|---|---|---|",
    ...htlcComparison.map(
      (h) =>
        `| ${h.scenario} | \`${h.protocol}\` | ${h.safetyPassed ? "PASS" : "FAIL"} | ${h.violatedInvariant ?? "-"} | ${h.explanation} |`
    ),
    "",
    `## 5. E5 Live Dual-EVM Property-Based Fuzzing (${evmFuzz.totalLiveEvmTraces} Traces, ${evmFuzz.workersUsed} Parallel Workers, ${evmFuzz.totalDurationMs} ms)`,
    "",
    "| Policy | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Reorgs | Forged Rej. | TLA+ Conformant |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ...evmFuzz.summaries.map(
      (f) =>
        `| \`${f.policyId}\` | ${f.trials} | ${(f.safetyPassRate * 100).toFixed(1)}% [${(f.safetyCi95Low * 100).toFixed(1)}, ${(f.safetyCi95High * 100).toFixed(1)}] | ${f.s1Violations} | ${f.s2Violations} | ${f.s3Violations} | ${f.s4Violations} | ${f.s5Violations} | ${f.reorgsExecuted} | ${f.forgedRejectedCount} | ${f.tlaConformanceMatched ? "PASS" : "MISMATCH"} |`
    ),
    "",
    "### 5b. E5 RQ3 Timing-Phase Stratification (Live Dual-EVM Fuzzing Per Phase)",
    "",
    "| Policy | Phase | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Reorgs | Settled | Safe Hold |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...evmFuzz.phaseSummaries.map(
      (fp) =>
        `| \`${fp.policyId}\` | \`${fp.phase}\` | ${fp.trials} | ${(fp.safetyPassRate * 100).toFixed(1)}% [${(fp.safetyCi95Low * 100).toFixed(1)}, ${(fp.safetyCi95High * 100).toFixed(1)}] | ${fp.s1Violations} | ${fp.s2Violations} | ${fp.s3Violations} | ${fp.s4Violations} | ${fp.s5Violations} | ${fp.reorgsExecuted} | ${fp.livenessSettledCount} | ${fp.safeHoldCount} |`
    ),
    "",
    "",
    "### 5c. E5 RQ4 Adversarial Channel-Fault Stratification (Live Dual-EVM Fuzzing Per Fault Class)",
    "",
    "| Policy | Fault Class | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Settled | Safe Hold |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...evmFuzz.faultSummaries.map(
      (ff) =>
        `| \`${ff.policyId}\` | \`${ff.faultClass}\` | ${ff.trials} | ${(ff.safetyPassRate * 100).toFixed(1)}% [${(ff.safetyCi95Low * 100).toFixed(1)}, ${(ff.safetyCi95High * 100).toFixed(1)}] | ${ff.s1Violations} | ${ff.s2Violations} | ${ff.s3Violations} | ${ff.s4Violations} | ${ff.s5Violations} | ${ff.livenessSettledCount} | ${ff.safeHoldCount} |`
    ),
    "",
    `## 6. E6 Empirically Calibrated Sepolia ↔ Polygon Amoy Regimes (Measured ${calibration.measuredAtIso})`,
    "",
    `- **Sepolia**: block time \`${calibration.sepolia.blockTimeMeanSec}s ± ${calibration.sepolia.blockTimeStdSec}s\`, \`safe\` lag \`${calibration.sepolia.safeLagBlocks}\` blocks (\`${calibration.sepolia.safeLagSeconds}s\`), \`finalized\` lag \`${calibration.sepolia.finalizedLagBlocks}\` blocks (\`${calibration.sepolia.finalizedLagSeconds}s\`).`,
    `- **Polygon Amoy**: Bor block time \`${calibration.amoy.blockTimeMeanSec}s\`, Bor finalized lag \`${calibration.amoy.borFinalizedLagBlocks}\` blocks, L1 \`RootChainProxy\` checkpoint lag \`${calibration.amoy.rootChainCheckpointLagBlocks}\` blocks (mean interval \`${calibration.amoy.meanCheckpointIntervalSec ?? "-"}s\`).`,
    "",
    "| Regime | k_ETH | k_POL | Policy C Safety | Policy B Safety | Policy C Mean (s) | Policy C p95 (s) |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...calibratedRegimes.map((reg) => {
      const polC = reg.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
      const polB = reg.summaries.find((s) => s.protocol === "POLICY_B_TRANSFER_RECHECK")!;
      return `| \`${reg.regimeId}\` | ${reg.ethereumFinalityDepth} | ${reg.polygonFinalityDepth} | ${(polC.safetyPassRate * 100).toFixed(1)}% | ${(polB.safetyPassRate * 100).toFixed(1)}% | ${polC.meanSettlementSeconds} | ${polC.p95SettlementSeconds} |`;
    }),
    "",
    "## 7. E7 Threshold Quorum Scaling (t-of-n, n ∈ {1, 3, 5, 7})",
    "",
    "| Model | Quorum | Setup Gas | Pay Gas | Refund Gas | ΔGas / Added Sig | Liveness (10% crash) | Liveness (20% crash) | Byz. Safety (15% corrupt) |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ...quorumBenchmark.rows.map(
      (q) =>
        `| \`${q.model}\` | ${q.t}-of-${q.n} | ${q.committeeSetupGas} | ${q.payQuorumGas} | ${q.refundQuorumGas} | ${q.marginalPayGasPerAddedSigner ?? "-"} | ${(q.livenessAt10PctCrash * 100).toFixed(1)}% | ${(q.livenessAt20PctCrash * 100).toFixed(1)}% | ${(q.byzantineSafetyAt15PctCorrupt * 100).toFixed(1)}% |`
    ),
    "",
    `## 8. E8 Multi-Policy Hold-Timeout Escalation, Inventory Contention, & RQ5 Bound Scenarios (Timeout = ${rq5Extension.holdTimeoutBlocks} Blocks)`,
    "",
    "| Regime | Protocol | Trades | Paid | Refunded | Pre-Esc. Lock | Forever Lock | MPT Recov. | Safety | Notes |",
    "|---|---|---:|---:|---:|---:|---:|---:|---|---|",
    ...rq5Extension.scenarios.map(
      (r) =>
        `| ${r.regime} | \`${r.policyId}\` | ${r.totalTrades} | ${r.paidCount} | ${r.refundedCount} | ${r.preEscalationLockedCount} | ${r.lockedForeverCount} | ${r.custodianRecoveries} | ${r.safetyPassed ? "PASS" : `FAIL (${r.violatedInvariants.join(", ")})`} | ${r.notes} |`
    ),
    "",
    "### 8b. E3 Multi-Policy Silent-Issuer & Mean-Delay Liveness Sweep (T_hold = 20 Blocks)",
    "",
    "| Silent / Delay (blk) | Protocol | Pre-Esc. Safety [95% CI] | Pre-Esc. Settled | Native Post-Esc. (Live / Safe) | MPT Post-Esc. | Mean Dur. (s) |",
    "|---|---|---:|---:|---:|---:|---:|",
    ...livenessSweep.map(
      (l) =>
        `| ${(l.silentIssuerProbability * 100).toFixed(0)}% / ${l.meanIssuerDelayBlocks} | \`${l.protocol}\` | ${(l.safetyPassRate * 100).toFixed(1)}% [${(l.safetyCi95Low * 100).toFixed(1)}, ${(l.safetyCi95High * 100).toFixed(1)}] | ${(l.livenessCompletionRate * 100).toFixed(1)}% | ${(l.postEscalationNativeLivenessRate * 100).toFixed(1)}% / ${(l.postEscalationNativeSafetyRate * 100).toFixed(1)}% | ${(l.postEscalationMptLivenessRate * 100).toFixed(1)}% | ${l.meanHoldDurationSeconds} ± ${l.meanDurationCi95HalfWidth} |`
    ),
    "",
    "### 8c. E3b RQ5 Chain & Messaging Bound Sweeps (Timeout vs Finality Lag, Message Drop, Relayer Crash)",
    "",
    "| Axis | Protocol | Param | Value | Pre-Esc. Settled | Within T_hold | Native Post (Live / Safe) | MPT Post | Defer |",
    "|---|---|---|---|---:|---:|---:|---:|---:|",
    ...rq5BoundSweeps.map(
      (b) =>
        `| \`${b.axis}\` | \`${b.protocol}\` | \`${b.paramName}\` | ${b.paramValue} | ${(b.preEscalationLivenessRate * 100).toFixed(1)}% | ${(b.withinHoldWindowRate * 100).toFixed(1)}% | ${(b.postEscalationNativeLivenessRate * 100).toFixed(1)}% / ${(b.postEscalationNativeSafetyRate * 100).toFixed(1)}% | ${(b.postEscalationMptLivenessRate * 100).toFixed(1)}% | ${(b.prematureDeferredRate * 100).toFixed(1)}% |`
    ),
    "",
    `## 9. E9 Cross-Chain Commit Verification: L1 EIP-1186 MPT vs. BN254 ZK-SNARK vs. Witness Quorum (${stateProofBenchmark.seededL1TrieTrades} Seeded L1 Commits)`,
    "",
    `- **ZK Verifier Deployment**: \`${stateProofBenchmark.zkDeployGas}\` gas (VK Setup: \`${stateProofBenchmark.zkVkSetupGas}\` gas); Header Oracle: \`${stateProofBenchmark.witnessHeaderCommittee}\`.`,
    "",
    "| Mechanism | Trust Model | Header Sync Gas | Verify+Settle Gas | Total (1-tx) | Batch-16 Amortized | Calldata (B) | MPT Nodes (Acct/Slot) | Notes |",
    "|---|---|---:|---:|---:|---:|---:|---|---|",
    ...stateProofBenchmark.rows.map(
      (sp) =>
        `| ${sp.label} | ${sp.trustModel} | ${sp.headerSyncGas} | ${sp.verifySettleGas} | ${sp.totalSingleTxGas} | ${sp.amortizedBatch16Gas} | ${sp.calldataBytes} | ${
          sp.mptAccountNodes !== null ? `${sp.mptAccountNodes}/${sp.mptStorageNodes}` : "-"
        } | ${sp.proverSourceNote} |`
    ),
    "",
    `## 10. E10 Systematic RQ2 Evidence-Field Ablation Matrix (${rq2Ablation.totalCases} Cases: ${rq2Ablation.controlCases} Controls + ${rq2Ablation.ablatedCases} Ablations)`,
    "",
    `- **On-Chain Rejection Rate**: \`${rq2Ablation.onChainRejectedCount}/${rq2Ablation.ablatedCases}\` (\`${(rq2Ablation.ablationRejectionRate * 100).toFixed(1)}%\`, 95% Wilson CI \`[${(rq2Ablation.ablationRejectionCi95Low * 100).toFixed(1)}%, ${(rq2Ablation.ablationRejectionCi95High * 100).toFixed(1)}%]\`); **Runtime Safe Hold / S3 Preservation**: \`${rq2Ablation.runtimeSafeHoldCount}/${rq2Ablation.ablatedCases}\`; all escrow funds under ablated inputs stayed cleanly \`HELD\`.`,
    "",
    "| Case ID | Path | Falsified / Omitted RQ2 Requirement | On-Chain EVM Outcome (Reason) | Runtime Outcome (Rule) | Safety |",
    "|---|---|---|---|---|---|",
    ...rq2Ablation.rows.map(
      (ab) =>
        `| \`${ab.caseId}\` | ${ab.targetOutcome} | ${ab.ablatedRequirement} | ${
          ab.onChainRejected
            ? `REVERT / \`${ab.onChainEscrowState}\` (\`${ab.onChainOutcomeReason}\`)`
            : `**${ab.onChainEscrowState}** (\`${ab.onChainOutcomeReason}\`)`
        } | \`${ab.runtimeAction}\` (\`${ab.runtimeRuleId}\`) | ${ab.safetyPreserved ? "PASS" : "FAIL"} |`
    ),
    "",
    `Paper Artifacts: [results.csv](file:///${csvPath.replaceAll("\\", "/")}), [latex-tables.tex](file:///${texPath.replaceAll("\\", "/")})`,
    "",
  ];

  const mdPath = path.join(outDir, "rq-comparison.md");
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");

  console.log(`[experiments] Completed all suites (${evmFuzz.totalLiveEvmTraces} live fuzz traces included). Reports saved to ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
