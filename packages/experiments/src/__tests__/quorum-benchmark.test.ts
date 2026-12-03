import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runQuorumScalingBenchmark } from "../quorum-benchmark.js";

describe("Threshold Multi-Sig Quorum Scaling (t-of-n, n in {1, 3, 5, 7})", () => {
  it("measures monotonic ECDSA gas scaling on live EVM and higher crash liveness for larger n", async () => {
    const res = await runQuorumScalingBenchmark(2000);
    const maj = res.rows.filter((r) => r.model === "MAJORITY_CFT");
    assert.equal(maj.length, 4); // n = 1, 3, 5, 7

    const [n1, n3, n5, n7] = maj;
    assert.equal(n1.t, 1);
    assert.equal(n3.t, 2);
    assert.equal(n5.t, 3);
    assert.equal(n7.t, 4);

    // Strictly monotonic EVM gas scaling with threshold t
    assert.ok(n3.payQuorumGas > n1.payQuorumGas);
    assert.ok(n5.payQuorumGas > n3.payQuorumGas);
    assert.ok(n7.payQuorumGas > n5.payQuorumGas);

    assert.ok(n3.refundQuorumGas > n1.refundQuorumGas);
    assert.ok(n5.refundQuorumGas > n3.refundQuorumGas);
    assert.ok(n7.refundQuorumGas > n5.refundQuorumGas);

    // Larger crash-tolerant majority quorums yield strictly higher liveness under 20% node crashes (RQ5)
    assert.ok(n7.livenessAt20PctCrash > n1.livenessAt20PctCrash);
    // BFT supermajority yields higher Byzantine resistance than 1-of-1 (RQ4)
    const bft7 = res.rows.find((r) => r.model === "BFT_SUPERMAJORITY" && r.n === 7)!;
    assert.ok(bft7.byzantineSafetyAt15PctCorrupt > n1.byzantineSafetyAt15PctCorrupt);
  });
});
