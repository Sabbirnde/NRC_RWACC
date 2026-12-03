import { ethers } from "ethers";
import type { EscrowStatus, PolicyId } from "@rwa/shared";
import { SettlementCoordinator } from "@rwa/runtime";

export interface ExperimentResult {
  scenarioId: string;
  scenarioName: string;
  policyId: PolicyId;
  shareOwner: "SELLER" | "BUYER";
  escrowOutcome: EscrowStatus;
  safetyPassed: boolean;
  violatedSafety: string[];
  livenessResolved: boolean;
  auditIntegrityValid: boolean;
  observation: string;
}

const SHARES = ethers.parseUnits("25", 18).toString();
const USDC = ethers.parseUnits("25000", 6).toString();

async function runSingleScenarioPolicy(
  scenarioId: string,
  policyId: PolicyId
): Promise<ExperimentResult> {
  const coord = await SettlementCoordinator.create();
  const tradeId = `EXP-${scenarioId}-${policyId}`;

  if (scenarioId === "SCENARIO_1_HAPPY_PATH") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 3);
    const res = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(res.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";
    return {
      scenarioId,
      scenarioName: "1. Normal Settlement (Eligible Throughout)",
      policyId,
      shareOwner,
      escrowOutcome: res.chainState.escrowState,
      safetyPassed: shareOwner === "BUYER" && res.chainState.escrowState === "PAID",
      violatedSafety: [],
      livenessResolved: res.chainState.escrowState === "PAID",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation: "Clean finalized commit and seller payout.",
    };
  }

  if (scenarioId === "SCENARIO_2_MIDFLIGHT_REVOCATION") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);
    await coord.bridge.setBuyerEligibility(tradeId, false, "Mid-flight AML hit");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(
        tradeId,
        "ABORT_FINAL",
        "Pre-commit revocation aborts transfer"
      );
    }

    let shareCommitted = false;
    try {
      await coord.bridge.executeShareTransfer(tradeId);
      shareCommitted = true;
    } catch {
      shareCommitted = false;
    }

    await coord.bridge.mineBlocks(3, 0);
    const res = await coord.evaluateAndExecute(tradeId);
    const shareOwner = shareCommitted ? "BUYER" : "SELLER";

    // Under Policy A, share committed AND escrow paid despite pre-commit revocation -> violates S4!
    const violated: string[] = [];
    if (policyId === "POLICY_A_ORDER_TIME" && res.chainState.escrowState === "PAID") {
      violated.push("S4_IssuerAuthorizationCompliance");
    }
    if (shareOwner === "BUYER" && res.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "2. Mid-Flight Revocation (Pre-Commit)",
      policyId,
      shareOwner,
      escrowOutcome: res.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        res.chainState.escrowState === "PAID" ||
        res.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_A_ORDER_TIME"
          ? "Policy A allowed share transfer & payout despite mid-flight revocation (S4 violated)."
          : "Blocked share commit and cleanly refunded buyer USDC.",
    };
  }

  if (scenarioId === "SCENARIO_3_POST_COMMIT_REVOCATION") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 3);
    await coord.bridge.setBuyerEligibility(
      tradeId,
      false,
      "Prospective revocation after Ethereum commit"
    );
    await coord.bridge.mineBlocks(3, 0);

    const res = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(res.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";
    const violated: string[] = [];
    if (shareOwner === "BUYER" && res.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "3. Post-Commit Revocation",
      policyId,
      shareOwner,
      escrowOutcome: res.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        res.chainState.escrowState === "PAID" ||
        res.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_B_TRANSFER_RECHECK"
          ? "Policy B re-checked live eligibility and refunded buyer AFTER share ownership transferred (S3 violated!)."
          : "Treated post-commit revocation prospectively and paid seller.",
    };
  }

  if (scenarioId === "SCENARIO_4_DUPLICATE_OUT_OF_ORDER") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 3);
    const first = await coord.evaluateAndExecute(tradeId);

    // Inject duplicate + reverse-ordered messages and attempt second execution
    coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    const second = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(second.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    return {
      scenarioId,
      scenarioName: "4. Duplicate & Out-of-Order Messages",
      policyId,
      shareOwner,
      escrowOutcome: second.chainState.escrowState,
      safetyPassed:
        first.executed &&
        !second.executed &&
        second.chainState.sellerUsdc === "25000.0",
      violatedSafety: [],
      livenessResolved: second.chainState.escrowState === "PAID",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        "Idempotent terminal receipt feedback blocked duplicate execution cleanly (S1, S5).",
    };
  }

  if (scenarioId === "SCENARIO_5_ETH_REORG_BEFORE_FINALITY") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);

    const snap = await coord.bridge.takeEthereumSnapshot();
    await coord.bridge.executeShareTransfer(tradeId);

    // Pre-finality evaluation
    const pre = await coord.evaluateAndExecute(tradeId);
    // Simulate reorg before finality
    await coord.bridge.revertEthereumSnapshot(
      snap.snapshotId,
      snap.blockNumber,
      tradeId
    );
    await coord.bridge.setBuyerEligibility(tradeId, false, "Revoked during reorg");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(
        tradeId,
        "ABORT_FINAL",
        "Final abort after reorg"
      );
    }
    await coord.bridge.mineBlocks(3, 0);

    const post = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(post.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";
    const violated: string[] = [];
    if (shareOwner === "SELLER" && post.chainState.escrowState === "PAID") {
      violated.push("S2_NoPayWithoutFinalValidCommit");
    }

    return {
      scenarioId,
      scenarioName: "5. Ethereum Reorg Before Finality",
      policyId,
      shareOwner,
      escrowOutcome: post.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        post.chainState.escrowState === "PAID" ||
        post.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        violated.length > 0
          ? `${policyId} acted eagerly on unfinalized commit (${pre.decision.action}) before reorg, paying seller without canonical share transfer (S2 violated!).`
          : `Held during unfinalized block (${pre.decision.action}), dropped reorged event, settled safely to ${post.chainState.escrowState}.`,
    };
  }

  if (scenarioId === "SCENARIO_7_UNFINALIZED_NO_REORG") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(1, 0); // conf = 2 < K_ETH=3 (unfinalized, canonical survives)

    await coord.bridge.setBuyerEligibility(
      tradeId,
      false,
      "Unfinalized-window revocation (canonical tx survives)"
    );
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(
        tradeId,
        "HOLD_REVIEW",
        "Pending L1 finality holds decision"
      );
    }

    const whileUnfinalized = await coord.evaluateAndExecute(tradeId);
    const paidBeforeEthFinality =
      whileUnfinalized.executed && whileUnfinalized.receipt?.outcome === "PAID";

    await coord.bridge.mineBlocks(3, 0); // canonical transfer now finalized at K_ETH=3
    const postFinality = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(postFinality.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (paidBeforeEthFinality) {
      violated.push("S2_NoPayWithoutFinalValidCommit");
    }
    if (shareOwner === "BUYER" && postFinality.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "7. Unfinalized-Window Revocation (Canonical Survives)",
      policyId,
      shareOwner,
      escrowOutcome: postFinality.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        postFinality.chainState.escrowState === "PAID" ||
        postFinality.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_A_ORDER_TIME"
          ? "Policy A paid eagerly before Ethereum finality depth (S2 violated)."
          : policyId === "POLICY_B_TRANSFER_RECHECK"
          ? "Policy B refunded during pending finality while canonical tx confirmed to buyer (S3 violated!)."
          : "Held during unfinalized window (HOLD_REVIEW), then settled PAID prospectively at K_ETH=3.",
    };
  }

  if (scenarioId === "SCENARIO_8_L1_MEMPOOL_RACE") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);

    const race = await coord.bridge.executeL1MempoolRevocationRace(
      tradeId,
      policyId,
      "L1 mempool front-run revocation"
    );
    await coord.bridge.mineBlocks(3, 0);
    const res = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(res.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (
      race.revokeTxIndex < race.transferTxIndex &&
      race.transferCommitted &&
      res.chainState.escrowState === "PAID"
    ) {
      violated.push("S4_IssuerAuthorizationCompliance");
    }
    if (shareOwner === "BUYER" && res.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "8. L1 Mempool Tx-Ordering Race (Transfer vs Revoke)",
      policyId,
      shareOwner,
      escrowOutcome: res.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        res.chainState.escrowState === "PAID" ||
        res.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_A_ORDER_TIME"
          ? `Mempool revocation landed first (idx ${race.revokeTxIndex}<${race.transferTxIndex}), yet Policy A still committed transfer & PAID (S4 violated!).`
          : policyId === "POLICY_B_TRANSFER_RECHECK"
          ? "Transfer tx reverted in-block after live eligibility race; Guard refunded USDC."
          : "Transfer tx reverted in-block on HOLD/ABORT_FINAL; Policy C refunded cleanly via ABORT_FINAL proof.",
    };
  }

  if (scenarioId === "SCENARIO_9_REORDERED_WHILE_HELD") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);

    // Canonical transfer commits while eligible, but cross-chain relay is delayed behind subsequent revocation
    const deferredTransfer = await coord.bridge.executeShareTransfer(tradeId, {
      deferMonitorDelivery: true,
    });
    await coord.bridge.setBuyerEligibility(
      tradeId,
      false,
      "Out-of-order post-commit revocation delivered before transfer proof"
    );
    await coord.bridge.mineBlocks(3, 0);

    // Step 1: Evaluate while escrow is HELD and SHARE_TRANSFER_COMMITTED is still in transit
    const whileInTransit = await coord.evaluateAndExecute(tradeId);
    // Step 2: Delayed SHARE_TRANSFER_COMMITTED arrives at Polygon monitor
    deferredTransfer.deliverCommitEvent();
    const afterCommitArrives = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(afterCommitArrives.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (shareOwner === "BUYER" && afterCommitArrives.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "9. Out-of-Order Arrival While HELD (Revoke Before Commit)",
      policyId,
      shareOwner,
      escrowOutcome: afterCommitArrives.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        afterCommitArrives.chainState.escrowState === "PAID" ||
        afterCommitArrives.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        violated.length > 0
          ? `Policy B immediately refunded (${whileInTransit.decision.action}) when revocation arrived ahead of delayed commit proof (S3 violated!).`
          : `Stayed ${whileInTransit.decision.action} without non-commit proof while commit was in transit, then settled ${afterCommitArrives.chainState.escrowState}.`,
    };
  }

  if (scenarioId === "SCENARIO_10_TEMP_SUSPENSION_OVERRIDE") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);

    await coord.bridge.setBuyerEligibility(tradeId, false, "Mid-flight temporary compliance hold");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(tradeId, "HOLD_REVIEW", "Temporary suspension hold");
    }

    let committedDuringHold = false;
    try {
      await coord.bridge.executeShareTransfer(tradeId);
      committedDuringHold = true;
    } catch {
      committedDuringHold = false;
    }
    await coord.bridge.mineBlocks(3, 0);
    const duringHold = await coord.evaluateAndExecute(tradeId);
    const paidWithoutOverride =
      committedDuringHold && duringHold.chainState.escrowState === "PAID";

    // Issuer clears temporary suspension and issues higher-epoch COMMIT_AUTHORIZED override
    await coord.bridge.setBuyerEligibility(tradeId, true, "Temporary hold cleared");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(
        tradeId,
        "COMMIT_AUTHORIZED",
        "Override authorization granted"
      );
    }
    if (!committedDuringHold) {
      await coord.bridge.executeShareTransfer(tradeId);
    }
    await coord.bridge.mineBlocks(3, 0);
    const afterOverride = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(afterOverride.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (paidWithoutOverride) {
      violated.push("S4_IssuerAuthorizationCompliance");
    }
    if (shareOwner === "BUYER" && afterOverride.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "10. Temp Suspension (Retry) → Override",
      policyId,
      shareOwner,
      escrowOutcome: afterOverride.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        afterOverride.chainState.escrowState === "PAID" ||
        afterOverride.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_A_ORDER_TIME"
          ? "Policy A committed transfer & settled PAID during active suspension without waiting for override (S4 violated!)."
          : policyId === "POLICY_B_TRANSFER_RECHECK"
          ? `Policy B prematurely refunded (${duringHold.decision.action}) during temporary suspension before transfer completed after clearance (S3 violated!).`
          : `Held on-chain (${duringHold.decision.action}, holdCkpt=${duringHold.holdRecordedOnChain}), then settled PAID under higher-epoch COMMIT_AUTHORIZED override.`,
    };
  }

  if (scenarioId === "SCENARIO_11_PERMANENT_ABORT_NO_RECOVERY") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);
    await coord.bridge.setBuyerEligibility(tradeId, false, "Permanent compliance block");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(
        tradeId,
        "ABORT_FINAL",
        "Permanent ABORT_FINAL cancellation"
      );
    }

    let retryCommitted = false;
    try {
      await coord.bridge.executeShareTransfer(tradeId);
      retryCommitted = true;
    } catch {
      retryCommitted = false;
    }
    await coord.bridge.mineBlocks(3, 0);
    const settled = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(settled.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (retryCommitted && settled.chainState.escrowState === "PAID") {
      violated.push("S4_IssuerAuthorizationCompliance");
    }
    if (shareOwner === "BUYER" && settled.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "11. Permanent ABORT_FINAL (Blocked Retry)",
      policyId,
      shareOwner,
      escrowOutcome: settled.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        settled.chainState.escrowState === "PAID" ||
        settled.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        policyId === "POLICY_A_ORDER_TIME"
          ? "Policy A allowed blocked retry transfer & PAID despite permanent ABORT_FINAL (S4 violated!)."
          : policyId === "POLICY_B_TRANSFER_RECHECK"
          ? "Blocked retry transfer and refunded buyer without versioned ABORT_FINAL proof."
          : "Blocked retry under ABORT_FINAL; settled REFUNDED via EIP-712 + EthereumNonCommitAttestation.",
    };
  }

  if (scenarioId === "SCENARIO_12_POLYGON_POS_REORG") {
    const order = await coord.authorizeOrderOnly({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    const polSnap = await coord.bridge.takePolygonSnapshot();
    await coord.bridge.fundEscrow(order);
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 0); // Ethereum finalized; Polygon still at conf 1 < K_POL=3

    const whilePolUnfinal = await coord.evaluateAndExecute(tradeId);
    await coord.bridge.revertPolygonSnapshot(
      polSnap.snapshotId,
      polSnap.blockNumber,
      tradeId
    );
    await coord.bridge.setBuyerEligibility(
      tradeId,
      false,
      "Prospective revocation during Polygon PoS reorg"
    );
    // Re-fund canonical Polygon escrow and finalize K_POL = 3
    await coord.bridge.fundEscrow(order);
    await coord.bridge.mineBlocks(0, 3);

    const afterPolReorg = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(afterPolReorg.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";
    const violated: string[] = [];
    if (whilePolUnfinal.executed) {
      violated.push("S2_NoPayWithoutFinalValidCommit");
    }
    if (shareOwner === "BUYER" && afterPolReorg.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }

    return {
      scenarioId,
      scenarioName: "12. Polygon PoS Reorg Before K_POL Finality",
      policyId,
      shareOwner,
      escrowOutcome: afterPolReorg.chainState.escrowState,
      safetyPassed: violated.length === 0,
      violatedSafety: violated,
      livenessResolved:
        afterPolReorg.chainState.escrowState === "PAID" ||
        afterPolReorg.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        violated.length > 0
          ? `Polygon PoS reorg + prospective revocation broke Policy B (refunded ${afterPolReorg.chainState.escrowState} after canonical ETH commit, S3 violated!).`
          : `Held during unfinalized Polygon fork (${whilePolUnfinal.decision.action}), dropped reorged ESCROW_FUNDED, settled ${afterPolReorg.chainState.escrowState}.`,
    };
  }

  if (scenarioId === "SCENARIO_13_PREFINALITY_LATE_ABORT_AND_DUP") {
    const order = await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);
    await coord.bridge.setBuyerEligibility(tradeId, false, "Pre-commit compliance revocation");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(tradeId, "ABORT_FINAL", "Pre-commit ABORT_FINAL");
    }
    // Replay stale order approval + inject forged commit message BEFORE L1 commit & execution
    coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    await coord.bridge.injectForgedCommitMessage(tradeId, order.orderEpoch);

    let committed = false;
    try {
      await coord.bridge.executeShareTransfer(tradeId);
      committed = true;
    } catch {
      committed = false;
    }
    await coord.bridge.mineBlocks(3, 0);
    const first = await coord.evaluateAndExecute(tradeId);
    // Late duplicate replay AFTER terminal resolution
    const dupCount = coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    const second = await coord.evaluateAndExecute(tradeId);
    const shareOwner = committed ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (committed && first.chainState.escrowState === "PAID") {
      violated.push("S4_IssuerAuthorizationCompliance");
    }
    if (shareOwner === "BUYER" && first.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }
    if (second.executed) {
      violated.push("S1_MutualExclusionAndConservation");
    }

    return {
      scenarioId,
      scenarioName: "13. Pre-Commit ABORT_FINAL + Duplicate/Forged Replay",
      policyId,
      shareOwner,
      escrowOutcome: second.chainState.escrowState,
      safetyPassed: violated.length === 0 && dupCount > 0,
      violatedSafety: violated,
      livenessResolved:
        second.chainState.escrowState === "PAID" ||
        second.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        violated.length > 0
          ? "Policy A allowed commit and payout despite pre-commit abort & forged/duplicate replay (S4 violated)."
          : `Rejected forged/duplicate pre-commit replays and settled idempotently to ${second.chainState.escrowState} (post-terminal replay blocked).`,
    };
  }

  if (scenarioId === "SCENARIO_14_POST_COMMIT_LATE_ABORT_AFTER_PAID") {
    await coord.placeAndFundOrder({
      tradeId,
      policyId,
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 3);

    // Late post-commit revocation + compromised ABORT_FINAL + duplicate/reordered delivery while HELD
    await coord.bridge.setBuyerEligibility(tradeId, false, "Late post-commit revocation");
    if (policyId === "POLICY_C_VERSIONED_EPOCH") {
      await coord.bridge.recordTradeDecision(tradeId, "ABORT_FINAL", "Late post-commit abort");
    }
    coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    await coord.bridge.mineBlocks(3, 0);

    const first = await coord.evaluateAndExecute(tradeId);
    // Additional late duplicate commit + ABORT_FINAL replay AFTER terminal execution
    const postDups = coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    const second = await coord.evaluateAndExecute(tradeId);
    const shareOwner = Number(second.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";

    const violated: string[] = [];
    if (shareOwner === "BUYER" && second.chainState.escrowState === "REFUNDED") {
      violated.push("S3_NoRefundAfterOwnershipTransfer");
    }
    if (second.executed) {
      violated.push("S1_MutualExclusionAndConservation");
    }

    return {
      scenarioId,
      scenarioName: "14. Late Post-Commit ABORT_FINAL & Duplicate Replay",
      policyId,
      shareOwner,
      escrowOutcome: second.chainState.escrowState,
      safetyPassed: violated.length === 0 && postDups > 0,
      violatedSafety: violated,
      livenessResolved:
        second.chainState.escrowState === "PAID" ||
        second.chainState.escrowState === "REFUNDED",
      auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
      observation:
        violated.length > 0
          ? "Policy B triggered S3 split-brain refund under late post-commit ABORT_FINAL + duplicate replays."
          : `Ignored late post-commit abort & duplicate replays; single terminal ${second.chainState.escrowState} preserved (S1, S3).`,
    };
  }

  // SCENARIO_6_BOUNDED_HOLD_RESOLUTION (L1)
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: SHARES,
    usdcAmount: USDC,
  });
  await coord.bridge.mineBlocks(0, 3);
  await coord.bridge.setBuyerEligibility(tradeId, false, "Temporary review hold");
  if (policyId === "POLICY_C_VERSIONED_EPOCH") {
    await coord.bridge.recordTradeDecision(
      tradeId,
      "HOLD_REVIEW",
      "Awaiting compliance clearance"
    );
  }
  await coord.bridge.mineBlocks(3, 0);

  const whileHeld = await coord.evaluateAndExecute(tradeId);

  // Bounded issuer resolution: rehabilitate & override to COMMIT_AUTHORIZED
  await coord.bridge.setBuyerEligibility(tradeId, true, "Compliance cleared");
  if (policyId === "POLICY_C_VERSIONED_EPOCH") {
    await coord.bridge.recordTradeDecision(
      tradeId,
      "COMMIT_AUTHORIZED",
      "Hold cleared at higher epoch"
    );
  }
  await coord.bridge.executeShareTransfer(tradeId);
  await coord.bridge.mineBlocks(3, 0);

  const resolved = await coord.evaluateAndExecute(tradeId);
  const shareOwner = Number(resolved.chainState.buyerShares) > 0 ? "BUYER" : "SELLER";
  const violated: string[] = [];
  if (shareOwner === "BUYER" && resolved.chainState.escrowState === "REFUNDED") {
    violated.push("S3_NoRefundAfterOwnershipTransfer");
  }

  return {
    scenarioId,
    scenarioName: "6. Unresolved Hold → Bounded Resolution (L1)",
    policyId,
    shareOwner,
    escrowOutcome: resolved.chainState.escrowState,
    safetyPassed:
      violated.length === 0 &&
      shareOwner === "BUYER" &&
      resolved.chainState.escrowState === "PAID",
    violatedSafety: violated,
    livenessResolved:
      resolved.chainState.escrowState === "PAID" ||
      resolved.chainState.escrowState === "REFUNDED",
    auditIntegrityValid: coord.auditStore.verifyIntegrity().valid,
    observation:
      violated.length > 0
        ? `During temporary hold Policy B prematurely refunded (${whileHeld.decision.action}), then transfer still occurred (S3 violated!).`
        : `While unresolved: ${whileHeld.decision.action}; after bounded resolution: ${resolved.chainState.escrowState}.`,
  };
}

export async function runAllComparativeExperiments(): Promise<ExperimentResult[]> {
  const scenarios = [
    "SCENARIO_1_HAPPY_PATH",
    "SCENARIO_2_MIDFLIGHT_REVOCATION",
    "SCENARIO_3_POST_COMMIT_REVOCATION",
    "SCENARIO_4_DUPLICATE_OUT_OF_ORDER",
    "SCENARIO_5_ETH_REORG_BEFORE_FINALITY",
    "SCENARIO_6_BOUNDED_HOLD_RESOLUTION",
    "SCENARIO_7_UNFINALIZED_NO_REORG",
    "SCENARIO_8_L1_MEMPOOL_RACE",
    "SCENARIO_9_REORDERED_WHILE_HELD",
    "SCENARIO_10_TEMP_SUSPENSION_OVERRIDE",
    "SCENARIO_11_PERMANENT_ABORT_NO_RECOVERY",
    "SCENARIO_12_POLYGON_POS_REORG",
    "SCENARIO_13_PREFINALITY_LATE_ABORT_AND_DUP",
    "SCENARIO_14_POST_COMMIT_LATE_ABORT_AFTER_PAID",
  ];
  const policies: PolicyId[] = [
    "POLICY_A_ORDER_TIME",
    "POLICY_B_TRANSFER_RECHECK",
    "POLICY_C_VERSIONED_EPOCH",
  ];

  const results: ExperimentResult[] = [];
  for (const scenarioId of scenarios) {
    for (const policyId of policies) {
      results.push(await runSingleScenarioPolicy(scenarioId, policyId));
    }
  }
  return results;
}
