import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runAllComparativeExperiments } from "./scenarios.js";
import { runMonteCarloFaultInjection } from "./stochastic-sweeps.js";
import { runLiveEvmFuzzing } from "./evm-fuzzer.js";

describe("RQ3 Timing-Phase-Stratified Comparison & Boundary Scenarios", () => {
  it("runs all 14 deterministic RQ3 & RQ4 scenarios (42 runs) with Policy C passing 14/14 and isolating Policy A/B failures", async () => {
    const results = await runAllComparativeExperiments();
    assert.equal(results.length, 42);

    const policyC = results.filter((r) => r.policyId === "POLICY_C_VERSIONED_EPOCH");
    assert.equal(policyC.length, 14);
    for (const row of policyC) {
      assert.equal(row.safetyPassed, true, `Expected Policy C PASS on ${row.scenarioId}`);
      assert.equal(row.livenessResolved, true, `Expected Policy C settled on ${row.scenarioId}`);
      assert.equal(row.auditIntegrityValid, true);
    }

    const expectViolation = (scenarioId: string, policyId: string, violation: string) => {
      const match = results.find((r) => r.scenarioId === scenarioId && r.policyId === policyId);
      assert.ok(match, `Missing result for ${scenarioId} / ${policyId}`);
      assert.equal(match.safetyPassed, false);
      assert.ok(
        match.violatedSafety.includes(violation),
        `Expected ${violation} for ${scenarioId}/${policyId}, got ${match.violatedSafety.join(",")}`
      );
    };

    expectViolation("SCENARIO_2_MIDFLIGHT_REVOCATION", "POLICY_A_ORDER_TIME", "S4_IssuerAuthorizationCompliance");
    expectViolation("SCENARIO_3_POST_COMMIT_REVOCATION", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_5_ETH_REORG_BEFORE_FINALITY", "POLICY_A_ORDER_TIME", "S2_NoPayWithoutFinalValidCommit");
    expectViolation("SCENARIO_5_ETH_REORG_BEFORE_FINALITY", "POLICY_B_TRANSFER_RECHECK", "S2_NoPayWithoutFinalValidCommit");
    expectViolation("SCENARIO_6_BOUNDED_HOLD_RESOLUTION", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_7_UNFINALIZED_NO_REORG", "POLICY_A_ORDER_TIME", "S2_NoPayWithoutFinalValidCommit");
    expectViolation("SCENARIO_7_UNFINALIZED_NO_REORG", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_8_L1_MEMPOOL_RACE", "POLICY_A_ORDER_TIME", "S4_IssuerAuthorizationCompliance");
    expectViolation("SCENARIO_9_REORDERED_WHILE_HELD", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_10_TEMP_SUSPENSION_OVERRIDE", "POLICY_A_ORDER_TIME", "S4_IssuerAuthorizationCompliance");
    expectViolation("SCENARIO_10_TEMP_SUSPENSION_OVERRIDE", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_11_PERMANENT_ABORT_NO_RECOVERY", "POLICY_A_ORDER_TIME", "S4_IssuerAuthorizationCompliance");
    expectViolation("SCENARIO_12_POLYGON_POS_REORG", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
    expectViolation("SCENARIO_13_PREFINALITY_LATE_ABORT_AND_DUP", "POLICY_A_ORDER_TIME", "S4_IssuerAuthorizationCompliance");
    expectViolation("SCENARIO_14_POST_COMMIT_LATE_ABORT_AFTER_PAID", "POLICY_B_TRANSFER_RECHECK", "S3_NoRefundAfterOwnershipTransfer");
  });

  it("stratifies E1 Monte-Carlo and E5 live EVM fuzzing across RQ3 phases and RQ4 channel faults (separating S1 vs S2 vs S3)", async () => {
    const mc = runMonteCarloFaultInjection();
    assert.equal(mc.phaseSummaries.length, 16); // 4 protocols x 4 timing phases
    assert.equal(mc.faultSummaries.length, 20); // 4 protocols x 5 RQ4 fault classes
    const polBOverall = mc.summaries.find((s) => s.protocol === "POLICY_B_TRANSFER_RECHECK")!;
    const htlcOverall = mc.summaries.find((s) => s.protocol === "HTLC_ATOMIC_SWAP")!;
    assert.equal(polBOverall.s1ViolationRate, 0); // Single-escrow conservation holds; failure is S3 split-brain!
    assert.ok(polBOverall.s3ViolationRate > 0.25);
    assert.ok(htlcOverall.s1ViolationRate > 0.1 && htlcOverall.s3ViolationRate > 0.1);
    const polCRq4Faults = mc.faultSummaries.filter((f) => f.protocol === "POLICY_C_VERSIONED_EPOCH");
    assert.ok(polCRq4Faults.every((f) => f.safetyPassRate === 1 && f.trials > 0));
    for (const summary of mc.summaries) {
      const subTrials = mc.phaseSummaries
        .filter((p) => p.protocol === summary.protocol)
        .reduce((acc, p) => acc + p.trials, 0);
      assert.equal(subTrials, summary.trials);
    }

    const polCPost = mc.phaseSummaries.find(
      (p) => p.protocol === "POLICY_C_VERSIONED_EPOCH" && p.phase === "POST_FINALITY"
    )!;
    const polBPost = mc.phaseSummaries.find(
      (p) => p.protocol === "POLICY_B_TRANSFER_RECHECK" && p.phase === "POST_FINALITY"
    )!;
    assert.equal(polCPost.safetyPassRate, 1);
    assert.ok(polBPost.s3ViolationRate > 0.7 && polBPost.safetyPassRate < 0.25);

    const fuzz = await runLiveEvmFuzzing({ trialsPerPolicy: 12, workers: 2, chunkSize: 6 });
    assert.equal(fuzz.phaseSummaries.length, 12); // 3 policies x 4 timing phases
    assert.equal(fuzz.faultSummaries.length, 15); // 3 policies x 5 RQ4 fault classes
    for (const s of fuzz.summaries) {
      const phaseSum = fuzz.phaseSummaries
        .filter((p) => p.policyId === s.policyId)
        .reduce((acc, p) => acc + p.trials, 0);
      assert.equal(phaseSum, s.trials);
      if (s.policyId === "POLICY_C_VERSIONED_EPOCH") {
        const phasesC = fuzz.phaseSummaries.filter((p) => p.policyId === s.policyId);
        const faultsC = fuzz.faultSummaries.filter((f) => f.policyId === s.policyId);
        assert.ok(phasesC.every((p) => p.passedAllInvariants === p.trials));
        assert.ok(faultsC.every((f) => f.passedAllInvariants === f.trials));
      }
    }
  });
});
