import { ethers } from "ethers";
import type { EscrowStatus, PolicyId } from "@rwa/shared";
import { SettlementCoordinator } from "@rwa/runtime";

export type FuzzRevocationPhase =
  | "NONE"
  | "PRE_COMMIT"
  | "UNFINALIZED_WINDOW"
  | "POST_COMMIT";

export type FuzzFaultClass =
  | "CLEAN_IN_ORDER"
  | "DELAYED_REORDERED"
  | "DUPLICATE_REPLAY"
  | "ETH_REORG"
  | "POLYGON_REORG";

export interface FuzzTrialViolation {
  trialIndex: number;
  policyId: PolicyId;
  tradeId: string;
  phase: FuzzRevocationPhase;
  reorgInjected: boolean;
  forgedInjected: boolean;
  duplicateInjected: boolean;
  violatedInvariants: string[];
  escrowOutcome: EscrowStatus;
  buyerGotShares: boolean;
}

export interface FuzzChunkRequest {
  policyId: PolicyId;
  policyIndex: number;
  startIndex: number;
  count: number;
  baseSeed: number;
}

export interface FuzzPhaseBucket {
  phase: FuzzRevocationPhase;
  trials: number;
  passedAllInvariants: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  reorgsExecuted: number;
  forgedRejectedCount: number;
  livenessSettledCount: number;
  safeHoldCount: number;
}

export interface FuzzFaultBucket {
  faultClass: FuzzFaultClass;
  trials: number;
  passedAllInvariants: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  livenessSettledCount: number;
  safeHoldCount: number;
}

export interface FuzzChunkResult {
  policyId: PolicyId;
  trials: number;
  passedAllInvariants: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  reorgsExecuted: number;
  polReorgsExecuted: number;
  forgedRejectedCount: number;
  duplicateReplaysBlocked: number;
  livenessSettledCount: number;
  safeHoldCount: number;
  durationMs: number;
  sampleViolations: FuzzTrialViolation[];
  phaseBuckets: Record<FuzzRevocationPhase, FuzzPhaseBucket>;
  faultBuckets: Record<FuzzFaultClass, FuzzFaultBucket>;
}

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Derives a deterministic per-trial seed independent of worker count or chunk boundaries.
 */
export function deriveTrialSeed(
  baseSeed: number,
  policyIndex: number,
  trialIndex: number
): number {
  let x = (baseSeed ^ Math.imul(policyIndex + 1, 0x9e3779b1) ^ Math.imul(trialIndex + 1, 0x85ebca6b)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

const SHARE_UNIT = ethers.parseUnits("1", 18);
const USDC_UNIT = ethers.parseUnits("1000", 6);

export async function executeFuzzChunk(req: FuzzChunkRequest): Promise<FuzzChunkResult> {
  const startMs = Date.now();
  const { policyId, policyIndex, startIndex, count, baseSeed } = req;

  // Bounded coordinator per chunk avoids quadratic memory/trie growth while reusing contracts across chunk trials.
  const coord = await SettlementCoordinator.create();

  let passedAll = 0;
  let s1Fail = 0;
  let s2Fail = 0;
  let s3Fail = 0;
  let s4Fail = 0;
  let s5Fail = 0;
  let reorgsExecuted = 0;
  let polReorgsExecuted = 0;
  let forgedRejectedCount = 0;
  let duplicateReplaysBlocked = 0;
  let livenessSettledCount = 0;
  let safeHoldCount = 0;
  const sampleViolations: FuzzTrialViolation[] = [];
  const makeBucket = (phase: FuzzRevocationPhase): FuzzPhaseBucket => ({
    phase,
    trials: 0,
    passedAllInvariants: 0,
    s1Violations: 0,
    s2Violations: 0,
    s3Violations: 0,
    s4Violations: 0,
    s5Violations: 0,
    reorgsExecuted: 0,
    forgedRejectedCount: 0,
    livenessSettledCount: 0,
    safeHoldCount: 0,
  });
  const phaseBuckets: Record<FuzzRevocationPhase, FuzzPhaseBucket> = {
    NONE: makeBucket("NONE"),
    PRE_COMMIT: makeBucket("PRE_COMMIT"),
    UNFINALIZED_WINDOW: makeBucket("UNFINALIZED_WINDOW"),
    POST_COMMIT: makeBucket("POST_COMMIT"),
  };
  const makeFaultBucket = (faultClass: FuzzFaultClass): FuzzFaultBucket => ({
    faultClass,
    trials: 0,
    passedAllInvariants: 0,
    s1Violations: 0,
    s2Violations: 0,
    s3Violations: 0,
    s4Violations: 0,
    s5Violations: 0,
    livenessSettledCount: 0,
    safeHoldCount: 0,
  });
  const faultBuckets: Record<FuzzFaultClass, FuzzFaultBucket> = {
    CLEAN_IN_ORDER: makeFaultBucket("CLEAN_IN_ORDER"),
    DELAYED_REORDERED: makeFaultBucket("DELAYED_REORDERED"),
    DUPLICATE_REPLAY: makeFaultBucket("DUPLICATE_REPLAY"),
    ETH_REORG: makeFaultBucket("ETH_REORG"),
    POLYGON_REORG: makeFaultBucket("POLYGON_REORG"),
  };

  for (let offset = 0; offset < count; offset++) {
    const i = startIndex + offset;
    const rng = createRng(deriveTrialSeed(baseSeed, policyIndex, i));
    const tradeId = `FUZZ-${policyId}-T${String(i).padStart(3, "0")}`;

    const preSnap = await coord.bridge.getChainSnapshot(tradeId);
    if (!preSnap.buyerEligible) {
      await coord.bridge.setBuyerEligibility(
        `RESET-${i}`,
        true,
        "Trial reset buyer eligibility"
      );
      await coord.bridge.mineBlocks(3, 0);
    }

    const startSnap = await coord.bridge.getChainSnapshot(tradeId);
    const startBuyerShares = Number(startSnap.buyerShares);
    const startSellerUsdc = Number(startSnap.sellerUsdc);
    const startBuyerUsdc = Number(startSnap.buyerUsdc);

    const revRoll = rng();
    const revPhase: FuzzRevocationPhase =
      revRoll < 0.30
        ? "NONE"
        : revRoll < 0.60
        ? "PRE_COMMIT"
        : revRoll < 0.80
        ? "UNFINALIZED_WINDOW"
        : "POST_COMMIT";

    const injectReorg = rng() < 0.30;
    const injectDup = rng() < 0.50;
    const injectForged = rng() < 0.30;
    const leaveUnresolvedHold = revPhase === "PRE_COMMIT" && rng() < 0.12;
    const earlyPolFinality = rng() < 0.60;
    const auxRng = createRng(deriveTrialSeed(baseSeed ^ 0x4b1d9e37, policyIndex, i));
    const injectPolReorg = auxRng() < 0.25;
    const injectDelayReorder = auxRng() < 0.35;

    let payExecCount = 0;
    let refundExecCount = 0;
    let preCommitRevoked = false;
    let commitFinalizedOnCanonical = false;
    let paidBeforeEthFinality = false;
    let overrideApplied = false;
    let sawForgedRejection = false;
    let reorgHappened = false;
    let polReorgHappened = false;
    let delayReorderedHappened = false;

    const observeExec = (res: Awaited<ReturnType<typeof coord.evaluateAndExecute>>) => {
      if (res.executed && res.receipt) {
        if (res.receipt.outcome === "PAID") {
          payExecCount += 1;
          if (!commitFinalizedOnCanonical) {
            paidBeforeEthFinality = true;
          }
        }
        if (res.receipt.outcome === "REFUNDED") refundExecCount += 1;
      }
      if (
        res.evidence.rejectedReasons.some((r) =>
          r.includes("Forged EIP-712 commit attestation")
        )
      ) {
        sawForgedRejection = true;
      }
    };

    let order;
    if (injectPolReorg) {
      order = await coord.authorizeOrderOnly({
        tradeId,
        policyId,
        shareAmount: SHARE_UNIT.toString(),
        usdcAmount: USDC_UNIT.toString(),
      });
      const polSnap = await coord.bridge.takePolygonSnapshot();
      await coord.bridge.fundEscrow(order);
      observeExec(await coord.evaluateAndExecute(tradeId));
      await coord.bridge.revertPolygonSnapshot(polSnap.snapshotId, polSnap.blockNumber, tradeId);
      polReorgHappened = true;
      polReorgsExecuted += 1;
      await coord.bridge.fundEscrow(order);
    } else {
      order = await coord.placeAndFundOrder({
        tradeId,
        policyId,
        shareAmount: SHARE_UNIT.toString(),
        usdcAmount: USDC_UNIT.toString(),
      });
    }
    if (earlyPolFinality) {
      await coord.bridge.mineBlocks(0, 3);
    }

    if (injectForged) {
      await coord.bridge.injectForgedCommitMessage(tradeId, order.orderEpoch);
      observeExec(await coord.evaluateAndExecute(tradeId));
    }

    if (revPhase === "PRE_COMMIT") {
      preCommitRevoked = true;
      await coord.bridge.setBuyerEligibility(
        tradeId,
        false,
        "Fuzz pre-commit revocation"
      );

      if (leaveUnresolvedHold) {
        if (policyId === "POLICY_C_VERSIONED_EPOCH") {
          await coord.bridge.recordTradeDecision(
            tradeId,
            "HOLD_REVIEW",
            "Fuzz bounded hold left pending"
          );
        }
        observeExec(await coord.evaluateAndExecute(tradeId));
      } else {
        const rehabilitate = rng() < 0.35;
        if (rehabilitate) {
          overrideApplied = true;
          await coord.bridge.setBuyerEligibility(
            tradeId,
            true,
            "Fuzz compliance override"
          );
          if (policyId === "POLICY_C_VERSIONED_EPOCH") {
            await coord.bridge.recordTradeDecision(
              tradeId,
              "COMMIT_AUTHORIZED",
              "Fuzz override authorized"
            );
          }
          try {
            await coord.bridge.executeShareTransfer(tradeId);
            commitFinalizedOnCanonical = true;
          } catch {
            commitFinalizedOnCanonical = false;
          }
        } else {
          if (policyId === "POLICY_C_VERSIONED_EPOCH") {
            await coord.bridge.recordTradeDecision(
              tradeId,
              "ABORT_FINAL",
              "Fuzz pre-commit abort"
            );
          }
          try {
            await coord.bridge.executeShareTransfer(tradeId);
            commitFinalizedOnCanonical = true;
          } catch {
            commitFinalizedOnCanonical = false;
          }
        }
      }
    } else if (revPhase === "UNFINALIZED_WINDOW") {
      if (injectReorg) {
        const ethSnap = await coord.bridge.takeEthereumSnapshot();
        await coord.bridge.executeShareTransfer(tradeId);
        observeExec(await coord.evaluateAndExecute(tradeId));
        await coord.bridge.revertEthereumSnapshot(
          ethSnap.snapshotId,
          ethSnap.blockNumber,
          tradeId
        );
        reorgHappened = true;
        reorgsExecuted += 1;
        preCommitRevoked = true;
        await coord.bridge.setBuyerEligibility(
          tradeId,
          false,
          "Fuzz revocation after reorg"
        );
        if (policyId === "POLICY_C_VERSIONED_EPOCH") {
          await coord.bridge.recordTradeDecision(
            tradeId,
            "ABORT_FINAL",
            "Fuzz abort after reorg"
          );
        }
        commitFinalizedOnCanonical = false;
      } else if (injectDelayReorder) {
        delayReorderedHappened = true;
        const xfer = await coord.bridge.executeShareTransfer(tradeId, {
          deferMonitorDelivery: true,
        });
        await coord.bridge.setBuyerEligibility(
          tradeId,
          false,
          "Fuzz delayed commit vs unfinalized revocation"
        );
        observeExec(await coord.evaluateAndExecute(tradeId));
        xfer.deliverCommitEvent();
        commitFinalizedOnCanonical = true;
      } else {
        await coord.bridge.executeShareTransfer(tradeId);
        observeExec(await coord.evaluateAndExecute(tradeId));
        await coord.bridge.setBuyerEligibility(
          tradeId,
          false,
          "Fuzz revocation during unfinalized window"
        );
        commitFinalizedOnCanonical = true;
      }
    } else {
      const ethSnap = injectReorg
        ? await coord.bridge.takeEthereumSnapshot()
        : null;
      if (!injectReorg && injectDelayReorder) {
        delayReorderedHappened = true;
        const xfer = await coord.bridge.executeShareTransfer(tradeId, {
          deferMonitorDelivery: true,
        });
        await coord.bridge.mineBlocks(3, 3);
        commitFinalizedOnCanonical = true;
        if (revPhase === "POST_COMMIT") {
          await coord.bridge.setBuyerEligibility(
            tradeId,
            false,
            "Fuzz post-commit revocation before delayed commit proof"
          );
        }
        observeExec(await coord.evaluateAndExecute(tradeId));
        xfer.deliverCommitEvent();
      } else {
        await coord.bridge.executeShareTransfer(tradeId);
        observeExec(await coord.evaluateAndExecute(tradeId));

        if (injectReorg && ethSnap) {
          await coord.bridge.revertEthereumSnapshot(
            ethSnap.snapshotId,
            ethSnap.blockNumber,
            tradeId
          );
          reorgHappened = true;
          reorgsExecuted += 1;
          await coord.bridge.executeShareTransfer(tradeId);
        }

        await coord.bridge.mineBlocks(3, 3);
        commitFinalizedOnCanonical = true;

        if (revPhase === "POST_COMMIT") {
          await coord.bridge.setBuyerEligibility(
            tradeId,
            false,
            "Fuzz post-commit prospective revocation"
          );
        }
      }
    }

    if (injectDup) {
      coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    }

    await coord.bridge.mineBlocks(3, 3);
    const finalEval = await coord.evaluateAndExecute(tradeId);
    observeExec(finalEval);

    if (injectDup) {
      coord.replayDuplicateAndOutOfOrderEvents(tradeId);
      const afterReplay = await coord.evaluateAndExecute(tradeId);
      observeExec(afterReplay);
      if (!afterReplay.executed) {
        duplicateReplaysBlocked += 1;
      }
    }

    if (sawForgedRejection) {
      forgedRejectedCount += 1;
    }

    const endSnap = await coord.bridge.getChainSnapshot(tradeId);
    const buyerGotShares =
      Math.round(Number(endSnap.buyerShares) - startBuyerShares) === 1;
    const sellerUsdcDelta = Math.round(Number(endSnap.sellerUsdc) - startSellerUsdc);
    const buyerUsdcDelta = Math.round(Number(endSnap.buyerUsdc) - startBuyerUsdc);

    const violated: string[] = [];

    const validConservation =
      (endSnap.escrowState === "PAID" &&
        sellerUsdcDelta === 1000 &&
        buyerUsdcDelta === -1000) ||
      (endSnap.escrowState === "REFUNDED" &&
        sellerUsdcDelta === 0 &&
        buyerUsdcDelta === 0) ||
      (endSnap.escrowState === "HELD" &&
        sellerUsdcDelta === 0 &&
        buyerUsdcDelta === -1000);
    if (
      payExecCount > 1 ||
      refundExecCount > 1 ||
      payExecCount + refundExecCount > 1 ||
      !validConservation
    ) {
      violated.push("S1");
      s1Fail += 1;
    }

    if (
      (endSnap.escrowState === "PAID" &&
        (!buyerGotShares || !commitFinalizedOnCanonical)) ||
      paidBeforeEthFinality
    ) {
      violated.push("S2");
      s2Fail += 1;
    }

    if (buyerGotShares && endSnap.escrowState === "REFUNDED") {
      violated.push("S3");
      s3Fail += 1;
    }

    if (
      endSnap.escrowState === "PAID" &&
      preCommitRevoked &&
      !overrideApplied
    ) {
      violated.push("S4");
      s4Fail += 1;
    }

    const auditOk = coord.auditStore.verifyIntegrity().valid;
    if (
      !auditOk ||
      (injectForged && !sawForgedRejection && !buyerGotShares && endSnap.escrowState === "PAID")
    ) {
      violated.push("S5");
      s5Fail += 1;
    }

    const pb = phaseBuckets[revPhase];
    pb.trials += 1;
    if (reorgHappened) pb.reorgsExecuted += 1;
    if (sawForgedRejection) pb.forgedRejectedCount += 1;
    if (violated.includes("S1")) pb.s1Violations += 1;
    if (violated.includes("S2")) pb.s2Violations += 1;
    if (violated.includes("S3")) pb.s3Violations += 1;
    if (violated.includes("S4")) pb.s4Violations += 1;
    if (violated.includes("S5")) pb.s5Violations += 1;

    if (violated.length === 0) {
      passedAll += 1;
      pb.passedAllInvariants += 1;
    } else if (sampleViolations.length < 6) {
      sampleViolations.push({
        trialIndex: i,
        policyId,
        tradeId,
        phase: revPhase,
        reorgInjected: reorgHappened,
        forgedInjected: injectForged,
        duplicateInjected: injectDup,
        violatedInvariants: violated,
        escrowOutcome: endSnap.escrowState,
        buyerGotShares,
      });
    }

    if (endSnap.escrowState === "PAID" || endSnap.escrowState === "REFUNDED") {
      livenessSettledCount += 1;
      pb.livenessSettledCount += 1;
    } else if (endSnap.escrowState === "HELD") {
      safeHoldCount += 1;
      pb.safeHoldCount += 1;
    }

    const trialFaults: FuzzFaultClass[] = [];
    if (!delayReorderedHappened && !injectDup && !reorgHappened && !polReorgHappened) {
      trialFaults.push("CLEAN_IN_ORDER");
    }
    if (delayReorderedHappened) trialFaults.push("DELAYED_REORDERED");
    if (injectDup) trialFaults.push("DUPLICATE_REPLAY");
    if (reorgHappened) trialFaults.push("ETH_REORG");
    if (polReorgHappened) trialFaults.push("POLYGON_REORG");
    for (const fc of trialFaults) {
      const fb = faultBuckets[fc];
      fb.trials += 1;
      if (violated.length === 0) fb.passedAllInvariants += 1;
      if (violated.includes("S1")) fb.s1Violations += 1;
      if (violated.includes("S2")) fb.s2Violations += 1;
      if (violated.includes("S3")) fb.s3Violations += 1;
      if (violated.includes("S4")) fb.s4Violations += 1;
      if (violated.includes("S5")) fb.s5Violations += 1;
      if (endSnap.escrowState === "PAID" || endSnap.escrowState === "REFUNDED") {
        fb.livenessSettledCount += 1;
      } else if (endSnap.escrowState === "HELD") {
        fb.safeHoldCount += 1;
      }
    }
  }

  return {
    policyId,
    trials: count,
    passedAllInvariants: passedAll,
    s1Violations: s1Fail,
    s2Violations: s2Fail,
    s3Violations: s3Fail,
    s4Violations: s4Fail,
    s5Violations: s5Fail,
    reorgsExecuted,
    polReorgsExecuted,
    forgedRejectedCount,
    duplicateReplaysBlocked,
    livenessSettledCount,
    safeHoldCount,
    durationMs: Date.now() - startMs,
    sampleViolations,
    phaseBuckets,
    faultBuckets,
  };
}
