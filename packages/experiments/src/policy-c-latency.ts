import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { id, isError } from "ethers";
import { SettlementCoordinator } from "@rwa/runtime";
import { resolveWorkspaceRoot } from "@rwa/shared";
import { runMonteCarloFaultInjection } from "./stochastic-sweeps.js";

const ethConfirmations = 12;
const polConfirmations = 6;
const policyId = "POLICY_C_VERSIONED_EPOCH";

async function createFixture() {
  const coordinator = await SettlementCoordinator.create();
  await coordinator.bridge.setHoldTimeoutAndFinalityBounds(20, ethConfirmations, polConfirmations);
  await coordinator.bridge.configureL1StateProofs();
  return coordinator;
}

async function measurePayout(
  coordinator: SettlementCoordinator,
  tradeId: string,
  reorg: boolean,
  prepareBeforeGate: boolean,
  checkEarlySubmission = false
) {
  const { bridge } = coordinator;
  const order = await coordinator.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: "1000000000000000000",
    usdcAmount: "1000000",
    expiryDelayBlocks: 64,
  });
  await bridge.mineBlocks(0, polConfirmations - 1);

  let commit;
  if (reorg) {
    const ancestor = await bridge.takeEthereumSnapshot();
    const orphan = await bridge.executeShareTransfer(tradeId);
    const stalePayout = prepareBeforeGate
      ? await bridge.prepareMptPayout(tradeId, orphan.blockNumber)
      : undefined;
    await bridge.revertEthereumSnapshot(ancestor.snapshotId, ancestor.blockNumber, tradeId);
    await bridge.mineBlocks(1, 0);
    if (stalePayout) {
      await assert.rejects(stalePayout, /Prepared MPT payout is stale/);
      assert.equal((await bridge.getChainSnapshot(tradeId)).escrowState, "HELD");
    }
    commit = await bridge.executeShareTransfer(tradeId);
    assert.ok(commit.blockNumber > orphan.blockNumber);
  } else {
    commit = await bridge.executeShareTransfer(tradeId);
  }

  const preparedPayout = prepareBeforeGate
    ? await bridge.prepareMptPayout(tradeId, commit.blockNumber)
    : undefined;
  await bridge.mineBlocks(ethConfirmations - 2, 0);
  if (checkEarlySubmission && preparedPayout) {
    const expected = id("EscrowL1FinalityDepthNotMet()").slice(0, 10);
    await assert.rejects(preparedPayout, (error) =>
      isError(error, "CALL_EXCEPTION") && error.data === expected
    );
    assert.equal((await bridge.getChainSnapshot(tradeId)).escrowState, "HELD");
  }

  // The commit block counts as the first confirmation on both ledgers.
  await bridge.mineBlocks(1, 0);
  const gateClearedAt = performance.now();
  const payout = preparedPayout
    ? await preparedPayout()
    : await bridge.paySellerViaMptProof(tradeId, commit.blockNumber);
  const settled = await bridge.getChainSnapshot(tradeId);
  assert.equal(settled.escrowState, "PAID");
  assert.equal(payout.receipt.recipient, bridge.sellerAddress);
  assert.equal(payout.receipt.usdcAmount, order.usdcAmount);
  assert.equal(payout.receipt.authorityEpoch, commit.commitEpoch);

  const { payoutIncludedAtMs, ...timings } = payout.timing;
  return {
    gateToPayoutMs: payoutIncludedAtMs - gateClearedAt,
    ...timings,
    discardedStaleProof: reorg && prepareBeforeGate,
  };
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
  return { medianMs: median, p95Ms: sorted[Math.ceil(0.95 * sorted.length) - 1] };
}

function summarizeRuns(runs: Awaited<ReturnType<typeof measurePayout>>[]) {
  return {
    gateToPayout: summarize(runs.map((run) => run.gateToPayoutMs)),
    preparation: summarize(runs.map((run) => run.preparationMs)),
    canonicalBlockCheck: summarize(runs.map((run) => run.revalidationMs)),
    checkpoint: summarize(runs.map((run) => run.checkpointMs)),
    payoutSubmission: summarize(runs.map((run) => run.payoutSubmissionMs)),
    payoutReceiptWait: summarize(runs.map((run) => run.payoutReceiptWaitMs)),
    payoutInclusion: summarize(runs.map((run) => run.payoutInclusionMs)),
  };
}

export async function runPolicyCLatencyBenchmark(pairs = 40) {
  if (!Number.isSafeInteger(pairs) || pairs < 2) throw new RangeError("At least two pairs are required");
  const baselineFixture = await createFixture();
  const preparedFixture = await createFixture();

  // Warm both routes for each trace before collecting timings and check the early gate.
  for (const reorg of [false, true]) {
    const tradeId = `latency-warmup-${reorg}`;
    await measurePayout(baselineFixture, tradeId, reorg, false);
    await measurePayout(preparedFixture, tradeId, reorg, true, !reorg);
  }

  const samples = [];
  for (let index = 0; index < pairs; index++) {
    const tradeId = `latency-pair-${index}`;
    const reorg = index % 2 === 1;
    const baseline = () => measurePayout(baselineFixture, tradeId, reorg, false);
    const prepared = () => measurePayout(preparedFixture, tradeId, reorg, true);
    const baselineFirst = Math.floor(index / 2) % 2 === 0;
    if (baselineFirst) {
      samples.push({ tradeId, reorg, baseline: await baseline(), prepared: await prepared() });
    } else {
      const preparedSample = await prepared();
      samples.push({ tradeId, reorg, baseline: await baseline(), prepared: preparedSample });
    }
  }

  return {
    generatedAtIso: new Date().toISOString(),
    environment: "In-process dual Hardhat EVMs with manually mined confirmations and automatic payout inclusion",
    confirmationDepths: { ethereum: ethConfirmations, polygon: polConfirmations },
    pairs,
    staleProofsRejected: samples.filter((sample) => sample.prepared.discardedStaleProof).length,
    summary: {
      baseline: summarizeRuns(samples.map((sample) => sample.baseline)),
      prepared: summarizeRuns(samples.map((sample) => sample.prepared)),
      pairedGateToPayoutSavings: summarize(samples.map(({ baseline, prepared }) =>
        baseline.gateToPayoutMs - prepared.gateToPayoutMs
      )),
    },
    samples,
  };
}

function runConfirmationSensitivity() {
  const workloads = [
    { name: "E1", reorgProbability: 0.20, meanReorgDepth: 1.5 },
    { name: "heavier reorgs", reorgProbability: 0.25, meanReorgDepth: 2.2 },
  ];
  const trialsPerDepth = 50_000;
  const seed = 20261203;
  const rows = workloads.flatMap(({ name, reorgProbability, meanReorgDepth }) =>
    [8, 10, ethConfirmations].map((ethereumFinalityDepth) => {
      const output = runMonteCarloFaultInjection({
        trialsPerPolicy: trialsPerDepth,
        seed,
        reorgProbability,
        meanReorgDepth,
        ethereumFinalityDepth,
        polygonFinalityDepth: polConfirmations,
      });
      const policy = output.summaries.find(({ protocol }) => protocol === policyId)!;
      return {
        workload: name,
        reorgProbability,
        meanReorgDepth,
        ethereumFinalityDepth,
        meanSettlementSeconds: policy.meanSettlementSeconds,
        p95SettlementSeconds: policy.p95SettlementSeconds,
        s2ViolationCount: policy.s2ViolationCount,
        s2ViolationRate: policy.s2ViolationCount / policy.trials,
      };
    })
  );
  return { seed, trialsPerDepth, polygonFinalityDepth: polConfirmations, rows };
}

async function main() {
  const pairs = process.argv[2] === undefined ? undefined : Number(process.argv[2]);
  const report = await runPolicyCLatencyBenchmark(pairs);
  const output = join(resolveWorkspaceRoot(), "artifacts", "experiment-reports", "policy-c-latency.json");
  const confirmationSensitivity = runConfirmationSensitivity();
  await writeFile(output, JSON.stringify({ ...report, confirmationSensitivity }, null, 2) + "\n");
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`Saved paired latency samples to ${output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
