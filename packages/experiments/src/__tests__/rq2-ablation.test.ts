import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRq2EvidenceAblationMatrix } from "../rq2-ablation.js";

describe("E10: Systematic RQ2 Evidence-Field Ablation Matrix", () => {
  it("settles valid PAY/REFUND controls and rejects 100% of single-requirement RQ2 ablations across PAY, REFUND, and HOLD", async () => {
    const res = await runRq2EvidenceAblationMatrix();
    assert.equal(res.controlCases, 2);
    assert.equal(res.ablatedCases, 13);
    assert.equal(res.totalCases, 15);
    assert.equal(res.onChainRejectedCount, 13);
    assert.equal(res.runtimeSafeHoldCount, 13);
    assert.equal(res.ablationRejectionRate, 1);

    for (const row of res.rows) {
      assert.equal(row.safetyPreserved, true, `Safety failed on ablation case ${row.caseId}`);
      if (!row.isControl) {
        assert.equal(row.onChainRejected, true, `Expected on-chain revert for ${row.caseId}`);
        assert.equal(row.onChainEscrowState, "HELD", `Expected HELD state for ${row.caseId}`);
        assert.notEqual(row.runtimeAction, row.targetOutcome === "REFUND" ? "REFUND_BUYER" : "INVALID");
      }
    }
  });
});
