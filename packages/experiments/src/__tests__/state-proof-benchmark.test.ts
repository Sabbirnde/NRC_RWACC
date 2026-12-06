import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runStateProofBenchmark } from "../state-proof-benchmark.js";

describe("E9: L1 MPT vs BN254 ZK State-Proof vs Witness Quorum Benchmark", () => {
  it("measures live EVM verification gas and calldata bytes across all 9 mechanisms", async () => {
    const res = await runStateProofBenchmark(8);
    assert.equal(res.rows.length, 9);

    const byId = new Map(res.rows.map((r) => [r.mechanismId, r]));
    const guard = byId.get("GUARD_RELAYED")!;
    const q1 = byId.get("WITNESS_QUORUM_1_OF_1")!;
    const q5 = byId.get("WITNESS_QUORUM_5_OF_7")!;
    const mpt = byId.get("L1_MPT_STORAGE_PROOF")!;
    const mptExcl = byId.get("L1_MPT_EXCLUSION_REFUND")!;
    const zk = byId.get("L1_ZK_SNARK_BN254")!;
    const beacon = byId.get("L1_BEACON_ZK_AND_MPT")!;
    const bls = byId.get("L1_BEACON_BLS12381_AND_MPT")!;

    assert.ok(guard.verifySettleGas > 50_000);
    assert.ok(q5.verifySettleGas > q1.verifySettleGas);
    assert.ok(mpt.headerSyncGas > 0);
    assert.ok(beacon.headerSyncGas > mpt.headerSyncGas);
    assert.ok(beacon.verifySettleGas > 100_000);
    assert.ok(bls.headerSyncGas > mpt.headerSyncGas);
    assert.ok(bls.verifySettleGas > 100_000);
    assert.ok(mpt.verifySettleGas > q1.verifySettleGas);
    assert.ok((mpt.mptAccountNodes ?? 0) >= 2);
    assert.ok((mpt.mptStorageNodes ?? 0) >= 2);
    assert.ok(mpt.amortizedBatch16Gas < mpt.totalSingleTxGas);
    assert.ok(mptExcl.verifySettleGas > 50_000);
    assert.ok(zk.verifySettleGas > 150_000);
    // Constant-size BN254 proof calldata stays smaller than dual-slot MPT RLP proof bytes
    assert.ok(zk.calldataBytes < mpt.calldataBytes);
  });
});
