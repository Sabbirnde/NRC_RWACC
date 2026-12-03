import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runLiveEvmFuzzing } from "../evm-fuzzer.js";

describe("Live Dual-EVM Fuzzing & Property-Based TLA+ Conformance", () => {
  it("runs 180 randomized adversarial traces across Policies A, B, and C on live Hardhat EVMs", async () => {
    const res = await runLiveEvmFuzzing({ trialsPerPolicy: 60, seed: 20261203 });
    assert.equal(res.totalLiveEvmTraces, 180);

    const policyA = res.summaries.find((s) => s.policyId === "POLICY_A_ORDER_TIME")!;
    const policyB = res.summaries.find((s) => s.policyId === "POLICY_B_TRANSFER_RECHECK")!;
    const policyC = res.summaries.find((s) => s.policyId === "POLICY_C_VERSIONED_EPOCH")!;

    // TLA+ Conformance: Policy A must violate S4/S2, Policy B must violate S3/S2, Policy C must pass 100% S1-S5!
    assert.ok(policyA.s4Violations > 0, "Policy A fuzzing must expose S4 violations");
    assert.ok(policyB.s3Violations > 0, "Policy B fuzzing must expose S3 violations");

    assert.equal(policyC.passedAllInvariants, 60);
    assert.equal(policyC.safetyPassRate, 1);
    assert.equal(policyC.s1Violations, 0);
    assert.equal(policyC.s2Violations, 0);
    assert.equal(policyC.s3Violations, 0);
    assert.equal(policyC.s4Violations, 0);
    assert.equal(policyC.s5Violations, 0);
    assert.ok(policyC.reorgsExecuted > 0, "Policy C fuzzing must exercise live evm_revert reorgs");
    assert.ok(policyC.forgedRejectedCount > 0, "Policy C fuzzing must reject forged EIP-712 messages");
    assert.ok(policyC.duplicateReplaysBlocked > 0, "Policy C fuzzing must block duplicate replays");
    assert.equal(policyC.tlaConformanceMatched, true);
    assert.ok(policyC.safetyCi95Low > 0.9 && policyC.safetyCi95High === 1);
    assert.ok(res.workersUsed >= 1);
  });

  it("produces bit-for-bit deterministic fuzz counts across single-worker vs multi-worker sharding", async () => {
    const single = await runLiveEvmFuzzing({ trialsPerPolicy: 6, seed: 4242, workers: 1, chunkSize: 6 });
    const parallel = await runLiveEvmFuzzing({ trialsPerPolicy: 6, seed: 4242, workers: 3, chunkSize: 2 });

    assert.equal(single.summaries.length, parallel.summaries.length);
    for (let i = 0; i < single.summaries.length; i++) {
      const a = single.summaries[i];
      const b = parallel.summaries[i];
      assert.equal(a.policyId, b.policyId);
      assert.equal(a.passedAllInvariants, b.passedAllInvariants);
      assert.equal(a.s1Violations, b.s1Violations);
      assert.equal(a.s2Violations, b.s2Violations);
      assert.equal(a.s3Violations, b.s3Violations);
      assert.equal(a.s4Violations, b.s4Violations);
      assert.equal(a.s5Violations, b.s5Violations);
      assert.equal(a.reorgsExecuted, b.reorgsExecuted);
      assert.equal(a.forgedRejectedCount, b.forgedRejectedCount);
      assert.equal(a.duplicateReplaysBlocked, b.duplicateReplaysBlocked);
    }
  });
});
