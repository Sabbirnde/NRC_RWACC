import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRq5ContentionAndEscalation } from "../rq5-contention-escalation.js";
import {
  runBoundedHoldLivenessSweep,
  runMonteCarloFaultInjection,
  runRq5BoundSweeps,
} from "../stochastic-sweeps.js";

describe("RQ5 Extension: Multi-Policy E3 Bound Sweeps & Live E8 Contention/Timeout Comparison", () => {
  it("wires meanIssuerDelayBlocks into E3 simulation and compares Policy A, B, HTLC, and C", () => {
    const fastDelay = runMonteCarloFaultInjection({
      trialsPerPolicy: 300,
      seed: 12345,
      silentIssuerProbability: 0,
      meanIssuerDelayBlocks: 3,
      maxHoldWindowBlocks: 20,
      enforceRq5Bounds: true,
    });
    const slowDelay = runMonteCarloFaultInjection({
      trialsPerPolicy: 300,
      seed: 12345,
      silentIssuerProbability: 0,
      meanIssuerDelayBlocks: 15,
      maxHoldWindowBlocks: 20,
      enforceRq5Bounds: true,
    });
    const fastC = fastDelay.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
    const slowC = slowDelay.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
    assert.ok(
      slowC.livenessCompletionRate < fastC.livenessCompletionRate,
      `Expected meanIssuerDelayBlocks=15 pre-escalation completion (${slowC.livenessCompletionRate}) < delay=3 (${fastC.livenessCompletionRate})`
    );
    assert.ok(
      slowC.meanSettlementSeconds > fastC.meanSettlementSeconds,
      `Expected meanIssuerDelayBlocks=15 latency (${slowC.meanSettlementSeconds}) > delay=3 (${fastC.meanSettlementSeconds})`
    );

    const e3 = runBoundedHoldLivenessSweep(200, 994411);
    assert.equal(e3.length, 16);
    for (const pid of [
      "POLICY_A_ORDER_TIME",
      "POLICY_B_TRANSFER_RECHECK",
      "HTLC_ATOMIC_SWAP",
      "POLICY_C_VERSIONED_EPOCH",
    ] as const) {
      const sub = e3.filter((r) => r.protocol === pid);
      assert.equal(sub.length, 4, `Expected 4 E3 delay/silence regimes for ${pid}`);
    }
    const e3C30 = e3.find(
      (r) => r.protocol === "POLICY_C_VERSIONED_EPOCH" && r.silentIssuerProbability === 0.3
    )!;
    assert.equal(e3C30.postEscalationNativeSafetyRate, 1);
    assert.equal(e3C30.postEscalationNativeLivenessRate, 1);

    const bounds = runRq5BoundSweeps(200, 995522);
    // 1. Premature timeout vs finality lag (T_hold <= k_ETH + k_POL = 18)
    const premC = bounds.find(
      (b) =>
        b.axis === "TIMEOUT_VS_FINALITY" &&
        b.protocol === "POLICY_C_VERSIONED_EPOCH" &&
        b.paramValue === 6
    )!;
    const safeC = bounds.find(
      (b) =>
        b.axis === "TIMEOUT_VS_FINALITY" &&
        b.protocol === "POLICY_C_VERSIONED_EPOCH" &&
        b.paramValue === 24
    )!;
    const premHtlc = bounds.find(
      (b) =>
        b.axis === "TIMEOUT_VS_FINALITY" &&
        b.protocol === "HTLC_ATOMIC_SWAP" &&
        b.paramValue === 6
    )!;
    assert.equal(premC.postEscalationNativeSafetyRate, 1);
    assert.ok(premC.prematureDeferredRate > 0);
    assert.equal(safeC.prematureDeferredRate, 0);
    assert.ok(premHtlc.s3ViolationRate > 0);

    // 2. Relayer crash fault tolerance (100% guard crash: Policy A/B lockup natively vs Policy C recovery)
    const crashA100 = bounds.find(
      (b) =>
        b.axis === "RELAYER_CRASH" &&
        b.protocol === "POLICY_A_ORDER_TIME" &&
        b.paramValue === 1.0
    )!;
    const crashB100 = bounds.find(
      (b) =>
        b.axis === "RELAYER_CRASH" &&
        b.protocol === "POLICY_B_TRANSFER_RECHECK" &&
        b.paramValue === 1.0
    )!;
    const crashC100 = bounds.find(
      (b) =>
        b.axis === "RELAYER_CRASH" &&
        b.protocol === "POLICY_C_VERSIONED_EPOCH" &&
        b.paramValue === 1.0
    )!;
    assert.equal(crashA100.postEscalationNativeLivenessRate, 0);
    assert.equal(crashB100.postEscalationNativeLivenessRate, 0);
    assert.equal(crashA100.postEscalationMptLivenessRate, 1);
    assert.equal(crashC100.postEscalationNativeSafetyRate, 1);
    assert.equal(crashC100.postEscalationNativeLivenessRate, 1);

    // 3. Message drop tolerance (30% loss)
    const dropA30 = bounds.find(
      (b) =>
        b.axis === "MESSAGE_DROP" &&
        b.protocol === "POLICY_A_ORDER_TIME" &&
        b.paramValue === 0.3
    )!;
    const dropC30 = bounds.find(
      (b) =>
        b.axis === "MESSAGE_DROP" &&
        b.protocol === "POLICY_C_VERSIONED_EPOCH" &&
        b.paramValue === 0.3
    )!;
    assert.ok(dropA30.postEscalationNativeLivenessRate < 1);
    assert.equal(dropC30.postEscalationNativeSafetyRate, 1);
    assert.equal(dropC30.postEscalationNativeLivenessRate, 1);
  });

  it("evaluates Policy A, B, HTLC, and C across live E8 silent-issuer, contention, premature-timeout, guard-crash, and message-drop regimes", async () => {
    const res = await runRq5ContentionAndEscalation();
    assert.equal(res.scenarios.length, 26);

    const polCRows = res.scenarios.filter((s) => s.policyId === "POLICY_C_VERSIONED_EPOCH");
    assert.equal(polCRows.length, 7);
    for (const s of polCRows) {
      assert.equal(s.safetyPassed, true, `Policy C failed in ${s.scenarioId}: ${s.notes}`);
      assert.equal(s.lockedForeverCount, 0, `Policy C locked funds in ${s.scenarioId}`);
    }

    const preA = res.scenarios.find((s) => s.scenarioId === "E8_SILENT_PRE_POL_A")!;
    assert.equal(preA.safetyPassed, false);
    assert.ok(preA.violatedInvariants.includes("S4_IssuerAuthorizationCompliance"));

    const postB = res.scenarios.find((s) => s.scenarioId === "E8_SILENT_POST_POL_B")!;
    assert.equal(postB.safetyPassed, false);
    assert.ok(postB.violatedInvariants.includes("S3_NoRefundAfterOwnershipTransfer"));

    const premB = res.scenarios.find((s) => s.scenarioId === "E8_PREM_TIMEOUT_POL_B")!;
    assert.equal(premB.safetyPassed, false);
    assert.ok(premB.violatedInvariants.includes("S3_NoRefundAfterOwnershipTransfer"));

    const crashA = res.scenarios.find((s) => s.scenarioId === "E8_RELAYER_CRASH_POL_A")!;
    const crashC = res.scenarios.find((s) => s.scenarioId === "E8_RELAYER_CRASH_POL_C")!;
    assert.equal(crashA.preEscalationLockedCount, 1);
    assert.equal(crashC.preEscalationLockedCount, 0);

    const dropA = res.scenarios.find((s) => s.scenarioId === "E8_MSG_DROP_POL_A")!;
    const dropC = res.scenarios.find((s) => s.scenarioId === "E8_MSG_DROP_POL_C")!;
    assert.equal(dropA.lockedForeverCount, 0);
    assert.equal(dropC.safetyPassed, true);
    assert.equal(dropC.lockedForeverCount, 0);
  });
});
