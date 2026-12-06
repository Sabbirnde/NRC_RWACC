import assert from "node:assert/strict";
import { test } from "node:test";
import { runPolicyCLatencyBenchmark } from "../policy-c-latency.js";

test("early MPT preparation preserves finality and rejects the orphaned proof", async () => {
  const result = await runPolicyCLatencyBenchmark(2);
  assert.deepEqual(result.confirmationDepths, { ethereum: 12, polygon: 6 });
  assert.equal(result.samples.length, 2);
  assert.equal(result.staleProofsRejected, 1);
  for (const { baseline, prepared } of result.samples) {
    assert.ok(baseline.gateToPayoutMs >= baseline.preparationMs);
    assert.ok(prepared.gateToPayoutMs >= prepared.payoutInclusionMs);
  }
});
