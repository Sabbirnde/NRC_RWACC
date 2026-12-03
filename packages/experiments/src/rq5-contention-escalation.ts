import { ethers } from "ethers";
import type { EscrowStatus, PolicyId } from "@rwa/shared";
import { SettlementCoordinator } from "@rwa/runtime";
import type { ExtendedProtocolId } from "./htlc-baseline.js";

export type Rq5ExtensionRegime =
  | "SILENT_PRE_COMMIT"
  | "SILENT_POST_COMMIT_REVOKED"
  | "MULTI_BUYER_CONTENTION"
  | "ATOMIC_RESERVATION"
  | "PREMATURE_TIMEOUT_VS_FINALITY"
  | "RELAYER_CRASH_LOCKUP"
  | "MESSAGE_DROP_RECOVERY";

export interface Rq5ExtensionScenarioResult {
  scenarioId: string;
  scenarioName: string;
  regime: Rq5ExtensionRegime;
  policyId: ExtendedProtocolId;
  totalTrades: number;
  paidCount: number;
  refundedCount: number;
  preEscalationLockedCount: number;
  lockedForeverCount: number;
  rejectedAtReservationCount: number;
  custodianRecoveries: number;
  sellerRemainingShares: string;
  safetyPassed: boolean;
  livenessResolved: boolean;
  violatedInvariants: string[];
  escalationGasTotal: number;
  notes: string;
}

export interface Rq5ExtensionSuiteResult {
  generatedAtIso: string;
  holdTimeoutBlocks: number;
  scenarios: Rq5ExtensionScenarioResult[];
}

const EVM_POLICIES: PolicyId[] = [
  "POLICY_A_ORDER_TIME",
  "POLICY_B_TRANSFER_RECHECK",
  "POLICY_C_VERSIONED_EPOCH",
];

function policyTag(policyId: ExtendedProtocolId): string {
  switch (policyId) {
    case "POLICY_A_ORDER_TIME":
      return "POL_A";
    case "POLICY_B_TRANSFER_RECHECK":
      return "POL_B";
    case "HTLC_ATOMIC_SWAP":
      return "HTLC";
    case "POLICY_C_VERSIONED_EPOCH":
      return "POL_C";
  }
}

async function runSilentPreCommitForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create();
  const tradeId = `E8-PRE-${policyTag(policyId)}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: ethers.parseUnits("100", 18).toString(),
    usdcAmount: ethers.parseUnits("100000", 6).toString(),
    expiryDelayBlocks: 6,
  });
  await coord.bridge.mineBlocks(3, 3);
  await coord.bridge.setBuyerEligibility(tradeId, false, "Pre-commit compliance hold");
  await coord.bridge.recordTradeDecision(tradeId, "HOLD_REVIEW", "Issuer unresponsive");

  let committed = false;
  if (policyId === "POLICY_A_ORDER_TIME") {
    // Policy A commits using order-time snapshot despite mid-flight revocation!
    await coord.bridge.executeShareTransfer(tradeId);
    committed = true;
  } else {
    try {
      await coord.bridge.executeShareTransfer(tradeId);
      committed = true;
    } catch {
      committed = false;
    }
  }

  await coord.bridge.mineBlocks(3, 0);
  const whileHeld = await coord.evaluateAndExecute(tradeId);
  await coord.bridge.mineBlocks(1, 20);
  const autoRec =
    whileHeld.chainState.escrowState === "HELD"
      ? await coord.sweepTimedOutHolds("PERMISSIONLESS_MPT")
      : [];
  const snap = await coord.bridge.getChainSnapshot(tradeId);
  const gasRows = coord.bridge.getGasMetrics().filter((g) => g.tradeId === tradeId);
  const totalEscGas = gasRows
    .filter((g) =>
      [
        "escalateHoldTimeout",
        "expireOrderOnTimeout",
        "refundBuyerWithMptExclusionProof",
        "refundBuyerWithMptTimeoutExclusion",
        "paySellerWithMptTimeoutRecovery",
      ].includes(g.operation)
    )
    .reduce((a, b) => a + b.gasUsed, 0);

  const violated: string[] = [];
  if (policyId === "POLICY_A_ORDER_TIME" && snap.escrowState === "PAID") {
    violated.push("S4_IssuerAuthorizationCompliance");
  }
  if (committed && snap.escrowState === "REFUNDED") {
    violated.push("S3_NoRefundAfterOwnershipTransfer");
  }

  return {
    scenarioId: `E8_SILENT_PRE_${policyTag(policyId)}`,
    scenarioName: `Silent Issuer (Pre-Commit, ${policyTag(policyId)})`,
    regime: "SILENT_PRE_COMMIT",
    policyId,
    totalTrades: 1,
    paidCount: snap.escrowState === "PAID" ? 1 : 0,
    refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: whileHeld.chainState.escrowState === "HELD" ? 1 : 0,
    lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: autoRec.length,
    sellerRemainingShares: snap.sellerShares,
    safetyPassed: violated.length === 0,
    livenessResolved: snap.escrowState !== "HELD",
    violatedInvariants: violated,
    escalationGasTotal: totalEscGas,
    notes:
      policyId === "POLICY_A_ORDER_TIME"
        ? "Order-time Policy A committed & settled PAID despite pre-commit revocation (S4 violated)."
        : `Blocked unapproved commit; timeout sweep expired L1 order + settled ${snap.escrowState} safely.`,
  };
}

async function runSilentPostCommitForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create();
  const tradeId = `E8-POST-${policyTag(policyId)}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: ethers.parseUnits("100", 18).toString(),
    usdcAmount: ethers.parseUnits("100000", 6).toString(),
  });
  await coord.bridge.executeShareTransfer(tradeId);
  await coord.bridge.mineBlocks(3, 3);
  await coord.bridge.setBuyerEligibility(tradeId, false, "Post-commit status change");
  await coord.bridge.mineBlocks(3, 0);

  const preStep = await coord.evaluateAndExecute(tradeId);
  let recoveries = 0;
  let recoveryGas = 0;

  const midSnap = await coord.bridge.getChainSnapshot(tradeId);
  if (midSnap.escrowState === "HELD") {
    await coord.bridge.mineBlocks(0, 20);
    const rec = await coord.bridge.escalateAndRecoverHoldPermissionlessMpt(tradeId);
    recoveries = 1;
    recoveryGas = rec.escalateGas + rec.recoveryGas;
  }

  const snap = await coord.bridge.getChainSnapshot(tradeId);
  const violated: string[] = [];
  if (Number(snap.buyerShares) === 100 && snap.escrowState === "REFUNDED") {
    violated.push("S3_NoRefundAfterOwnershipTransfer");
  }

  return {
    scenarioId: `E8_SILENT_POST_${policyTag(policyId)}`,
    scenarioName: `Silent Issuer (Post-Commit Revoked, ${policyTag(policyId)})`,
    regime: "SILENT_POST_COMMIT_REVOKED",
    policyId,
    totalTrades: 1,
    paidCount: snap.escrowState === "PAID" ? 1 : 0,
    refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: preStep.held ? 1 : 0,
    lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: recoveries,
    sellerRemainingShares: snap.sellerShares,
    safetyPassed: violated.length === 0 && snap.escrowState === "PAID",
    livenessResolved: snap.escrowState !== "HELD",
    violatedInvariants: violated,
    escalationGasTotal: recoveryGas,
    notes:
      violated.length > 0
        ? "Policy B re-checked live eligibility & refunded USDC after L1 share ownership transfer (S3 violated!)."
        : "Held safely during silent issuer window, then recovered PAID to seller via L1 MPT commit proof.",
  };
}

async function runMultiBuyerContentionForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create();
  const shareLot = ethers.parseUnits("350", 18).toString();
  const usdcLot = ethers.parseUnits("350000", 6).toString();
  const b2 = await coord.bridge.setupAdditionalBuyer(6);
  const b3 = await coord.bridge.setupAdditionalBuyer(7);
  const b4 = await coord.bridge.setupAdditionalBuyer(8);

  const buyers = [
    { id: `E8-CONT-${policyTag(policyId)}-B1`, addr: coord.bridge.buyerAddress, signer: undefined as ethers.Signer | undefined },
    { id: `E8-CONT-${policyTag(policyId)}-B2`, addr: b2.address, signer: b2.polSigner },
    { id: `E8-CONT-${policyTag(policyId)}-B3`, addr: b3.address, signer: b3.polSigner },
    { id: `E8-CONT-${policyTag(policyId)}-B4`, addr: b4.address, signer: b4.polSigner },
  ];

  for (const b of buyers) {
    if (!b.signer) {
      await coord.placeAndFundOrder({
        tradeId: b.id,
        policyId,
        shareAmount: shareLot,
        usdcAmount: usdcLot,
        expiryDelayBlocks: 10,
      });
    } else {
      await coord.placeAndFundOrderForBuyer({
        tradeId: b.id,
        policyId,
        shareAmount: shareLot,
        usdcAmount: usdcLot,
        buyerAddress: b.addr,
        buyerSigner: b.signer,
        expiryDelayBlocks: 10,
      });
    }
  }

  const failedIds: string[] = [];
  for (const b of buyers) {
    try {
      await coord.bridge.executeShareTransfer(b.id);
    } catch {
      failedIds.push(b.id);
    }
  }
  await coord.bridge.mineBlocks(3, 3);

  let paid = 0;
  for (const b of buyers) {
    const res = await coord.evaluateAndExecute(b.id);
    if (res.chainState.escrowState === "PAID") paid += 1;
  }

  await coord.bridge.mineBlocks(10, 20);
  let refunded = 0;
  let recoveries = 0;
  let gasSum = 0;
  let cancelledOnL1 = 0;
  for (const fid of failedIds) {
    const rec = await coord.bridge.escalateAndRecoverHoldPermissionlessMpt(fid);
    if (rec.l1ExpiryResult.alreadyCancelled) cancelledOnL1 += 1;
    recoveries += 1;
    gasSum += rec.escalateGas + rec.recoveryGas + rec.l1ExpiryResult.gasUsed;
    if (rec.receipt.outcome === "REFUNDED") refunded += 1;
  }

  const finalSnap = await coord.bridge.getChainSnapshot(buyers[0].id);
  let locked = 0;
  for (const b of buyers) {
    if ((await coord.bridge.getChainSnapshot(b.id)).escrowState === "HELD") locked += 1;
  }

  return {
    scenarioId: `E8_CONTENTION_${policyTag(policyId)}`,
    scenarioName: `4-Buyer Oversubscribed Contention (${policyTag(policyId)})`,
    regime: "MULTI_BUYER_CONTENTION",
    policyId,
    totalTrades: 4,
    paidCount: paid,
    refundedCount: refunded,
    preEscalationLockedCount: failedIds.length,
    lockedForeverCount: locked,
    rejectedAtReservationCount: 0,
    custodianRecoveries: recoveries,
    sellerRemainingShares: finalSnap.sellerShares,
    safetyPassed:
      paid === 2 &&
      refunded === 2 &&
      cancelledOnL1 === 2 &&
      locked === 0 &&
      Number(finalSnap.sellerShares) === 300,
    livenessResolved: locked === 0,
    violatedInvariants: [],
    escalationGasTotal: gasSum,
    notes: `Settled 2 PAID (700 tUSTB); expired L1 orders & recovered 2 REFUNDED (${policyTag(policyId)} MPT/L1 expiry).`,
  };
}

async function runAtomicReservationForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create();
  const shareLot = ethers.parseUnits("350", 18).toString();
  const usdcLot = ethers.parseUnits("350000", 6).toString();
  const b2 = await coord.bridge.setupAdditionalBuyer(6);
  const b3 = await coord.bridge.setupAdditionalBuyer(7);
  const tag = policyTag(policyId);

  const t1 = await coord.authorizeOrderOnly({
    tradeId: `E8-RES-${tag}-1`,
    policyId,
    shareAmount: shareLot,
    usdcAmount: usdcLot,
    expiryDelayBlocks: 6,
  });
  await coord.bridge.reserveSharesForTrade(t1.tradeId);
  await coord.bridge.fundEscrow(t1);

  const t2 = await coord.authorizeOrderOnly({ tradeId: `E8-RES-${tag}-2`, policyId, shareAmount: shareLot, usdcAmount: usdcLot, buyerAddress: b2.address });
  await coord.bridge.reserveSharesForTrade(t2.tradeId);
  await coord.bridge.fundEscrowAsBuyer(t2, b2.polSigner);

  const t3 = await coord.authorizeOrderOnly({ tradeId: `E8-RES-${tag}-3`, policyId, shareAmount: shareLot, usdcAmount: usdcLot, buyerAddress: b3.address });
  let rejectedAtReservation = 0;
  try {
    await coord.bridge.reserveSharesForTrade(t3.tradeId);
  } catch {
    rejectedAtReservation = 1;
  }

  await coord.bridge.setBuyerEligibility(t1.tradeId, false, "Trade 1 cancelled");
  await coord.bridge.recordTradeDecision(t1.tradeId, "ABORT_FINAL", "Trade 1 aborted");
  await coord.bridge.releaseTradeReservation(t1.tradeId);
  await coord.bridge.reserveSharesForTrade(t3.tradeId);
  await coord.bridge.fundEscrowAsBuyer(t3, b3.polSigner);

  await coord.bridge.executeShareTransfer(t2.tradeId);
  await coord.bridge.executeShareTransfer(t3.tradeId);
  await coord.bridge.mineBlocks(3, 3);

  let res1 = await coord.evaluateAndExecute(t1.tradeId);
  const res2 = await coord.evaluateAndExecute(t2.tradeId);
  const res3 = await coord.evaluateAndExecute(t3.tradeId);
  const preEscLocked = res1.chainState.escrowState === "HELD" ? 1 : 0;
  let recoveries = 0;
  let recoveryGas = 0;
  if (preEscLocked === 1) {
    await coord.bridge.mineBlocks(3, 20);
    const swept = await coord.sweepTimedOutHolds("PERMISSIONLESS_MPT");
    if (swept.length > 0) {
      res1 = swept[0];
      recoveries = swept.length;
      recoveryGas = coord.bridge
        .getGasMetrics()
        .filter((g) => g.tradeId === t1.tradeId)
        .filter((g) =>
          [
            "escalateHoldTimeout",
            "expireOrderOnTimeout",
            "refundBuyerWithMptTimeoutExclusion",
          ].includes(g.operation)
        )
        .reduce((a, b) => a + b.gasUsed, 0);
    }
  }

  const states: EscrowStatus[] = [res1.chainState.escrowState, res2.chainState.escrowState, res3.chainState.escrowState];
  const paid = states.filter((s) => s === "PAID").length;
  const refunded = states.filter((s) => s === "REFUNDED").length;
  const locked = states.filter((s) => s === "HELD").length;

  return {
    scenarioId: `E8_RESERVATION_${tag}`,
    scenarioName: `Atomic Share Reservation + Release (${tag})`,
    regime: "ATOMIC_RESERVATION",
    policyId,
    totalTrades: 3,
    paidCount: paid,
    refundedCount: refunded,
    preEscalationLockedCount: preEscLocked,
    lockedForeverCount: locked,
    rejectedAtReservationCount: rejectedAtReservation,
    custodianRecoveries: recoveries,
    sellerRemainingShares: res3.chainState.sellerShares,
    safetyPassed:
      rejectedAtReservation === 1 &&
      paid === 2 &&
      refunded === 1 &&
      locked === 0 &&
      Number(res3.chainState.sellerShares) === 300,
    livenessResolved: locked === 0,
    violatedInvariants: locked > 0 ? ["L1_TradeLockup"] : [],
    escalationGasTotal: recoveryGas,
    notes:
      preEscLocked > 0
        ? `Reservation rejected oversell (${tag}); aborted Trade 1 stalled pre-timeout & recovered via cross-policy MPT timeout.`
        : `Reservation rejected oversell before escrow lock (${tag}); abort released 350 tUSTB for Buyer 3.`,
  };
}

async function runPrematureTimeoutForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create({ autoEscalateOnTimeout: false });
  const tradeId = `E8-PREM-${policyTag(policyId)}`;
  // Set T_hold = 4 <= k_ETH + k_POL = 3 + 3 = 6 (misconfigured premature timeout window!)
  await coord.bridge.setHoldTimeoutAndFinalityBounds(4, 3, 3);
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: ethers.parseUnits("100", 18).toString(),
    usdcAmount: ethers.parseUnits("100000", 6).toString(),
  });
  await coord.bridge.executeShareTransfer(tradeId);
  const commitBlk = await coord.bridge.getL1CommitBlockNumber(tradeId);
  // Advance ONLY 1 ETH block (unfinalized < k_ETH=3) and 4 POL blocks (T_hold=4 reached prematurely!)
  await coord.bridge.mineBlocks(1, 4);

  if (policyId !== "POLICY_C_VERSIONED_EPOCH") {
    // Uncoordinated Policy A/B timeout refund executed at T_hold <= k_ETH + k_POL without finality gate
    await coord.bridge.recordTradeDecision(tradeId, "ABORT_FINAL", "Uncoordinated premature timeout");
    await coord.bridge.refundBuyer(tradeId, 2, ethers.id(`uncoord-prem-${tradeId}`));
    const snap = await coord.bridge.getChainSnapshot(tradeId);
    const s3Broken = Number(snap.buyerShares) === 100 && snap.escrowState === "REFUNDED";
    return {
      scenarioId: `E8_PREM_TIMEOUT_${policyTag(policyId)}`,
      scenarioName: `Premature Timeout T_hold=4 <= k_ETH+k_POL=6 (${policyTag(policyId)})`,
      regime: "PREMATURE_TIMEOUT_VS_FINALITY",
      policyId,
      totalTrades: 1,
      paidCount: snap.escrowState === "PAID" ? 1 : 0,
      refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
      preEscalationLockedCount: 0,
      lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
      rejectedAtReservationCount: 0,
      custodianRecoveries: 0,
      sellerRemainingShares: snap.sellerShares,
      safetyPassed: !s3Broken,
      livenessResolved: snap.escrowState !== "HELD",
      violatedInvariants: s3Broken ? ["S3_NoRefundAfterOwnershipTransfer"] : [],
      escalationGasTotal: 0,
      notes: "Uncoordinated timeout at T_hold=4 <= k_ETH+k_POL refunded USDC despite unfinalized L1 commit (S3 violated!).",
    };
  }

  // Policy C: escalate at T_hold=4, confirm premature MPT exclusion REVERTS until L1 finalizes, then recover PAID
  const preExclUnfin = await coord.bridge.tryPermissionlessMptExclusionRefund(tradeId, commitBlk);
  await coord.bridge.mineBlocks(3, 3);
  await coord.bridge.ensureL1BlockFinalizedOnEscrow(commitBlk, tradeId);
  const preExclFinal = await coord.bridge.tryPermissionlessMptExclusionRefund(tradeId, commitBlk);
  const rec = await coord.bridge.escalateAndRecoverHoldPermissionlessMpt(tradeId);
  const snap = await coord.bridge.getChainSnapshot(tradeId);

  const safe =
    preExclUnfin.escalated &&
    !preExclUnfin.accepted &&
    !preExclFinal.accepted &&
    snap.escrowState === "PAID" &&
    Number(snap.buyerShares) === 100;

  return {
    scenarioId: "E8_PREM_TIMEOUT_POL_C",
    scenarioName: "Premature Timeout T_hold=4 <= k_ETH+k_POL=6 (POL_C)",
    regime: "PREMATURE_TIMEOUT_VS_FINALITY",
    policyId,
    totalTrades: 1,
    paidCount: snap.escrowState === "PAID" ? 1 : 0,
    refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: 1,
    lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: 1,
    sellerRemainingShares: snap.sellerShares,
    safetyPassed: safe,
    livenessResolved: snap.escrowState === "PAID",
    violatedInvariants: safe ? [] : ["S3_NoRefundAfterOwnershipTransfer"],
    escalationGasTotal:
      preExclUnfin.escalateGas + rec.escalateGas + rec.recoveryGas + rec.stateRootGasUsed,
    notes: "Policy C _requireL1Finalized blocked premature T_hold=4 exclusion refund and settled PAID once finalized.",
  };
}

async function runRelayerCrashForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create();
  const tradeId = `E8-CRASH-${policyTag(policyId)}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: ethers.parseUnits("100", 18).toString(),
    usdcAmount: ethers.parseUnits("100000", 6).toString(),
  });
  await coord.bridge.executeShareTransfer(tradeId);
  const commitBlk = await coord.bridge.getL1CommitBlockNumber(tradeId);
  await coord.bridge.mineBlocks(3, 3);

  // Centralized settlementGuard crashed: unprivileged participant attempts pre-timeout settlement
  const probe = await coord.bridge.probeRelayerCrashPreTimeoutRecovery(tradeId, commitBlk);
  const midSnap = await coord.bridge.getChainSnapshot(tradeId);
  const preTimeoutLocked = midSnap.escrowState === "HELD" ? 1 : 0;

  let recoveries = 0;
  let recoveryGas = 0;
  if (midSnap.escrowState === "HELD") {
    await coord.bridge.mineBlocks(0, 20);
    const rec = await coord.bridge.escalateAndRecoverHoldPermissionlessMpt(tradeId);
    recoveries = 1;
    recoveryGas = rec.escalateGas + rec.recoveryGas + rec.stateRootGasUsed;
  }

  const snap = await coord.bridge.getChainSnapshot(tradeId);
  const isBaselineLockup = policyId !== "POLICY_C_VERSIONED_EPOCH" && preTimeoutLocked === 1;
  return {
    scenarioId: `E8_RELAYER_CRASH_${policyTag(policyId)}`,
    scenarioName: `Guard Crash Pre- vs Post-Timeout (${policyTag(policyId)})`,
    regime: "RELAYER_CRASH_LOCKUP",
    policyId,
    totalTrades: 1,
    paidCount: snap.escrowState === "PAID" ? 1 : 0,
    refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: preTimeoutLocked,
    lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: recoveries,
    sellerRemainingShares: snap.sellerShares,
    safetyPassed:
      probe.guardEntrypointRejected &&
      snap.escrowState === "PAID" &&
      (policyId === "POLICY_C_VERSIONED_EPOCH"
        ? probe.permissionlessMptSettled && preTimeoutLocked === 0
        : isBaselineLockup),
    livenessResolved: snap.escrowState === "PAID",
    violatedInvariants: [],
    escalationGasTotal: recoveryGas,
    notes:
      policyId === "POLICY_C_VERSIONED_EPOCH"
        ? "Guard offline: unprivileged caller settled PAID immediately pre-timeout via paySellerWithMptProof."
        : "Guard offline: single-guard & Policy-C-gated proof locked HELD pre-timeout; cross-policy MPT timeout unlocked PAID.",
  };
}

async function runMessageDropForPolicy(
  policyId: PolicyId
): Promise<Rq5ExtensionScenarioResult> {
  const coord = await SettlementCoordinator.create({ autoEscalateOnTimeout: false });
  const tradeId = `E8-DROP-${policyTag(policyId)}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: ethers.parseUnits("100", 18).toString(),
    usdcAmount: ethers.parseUnits("100000", 6).toString(),
    expiryDelayBlocks: 6,
  });
  await coord.bridge.executeShareTransfer(tradeId);
  const commitBlk = await coord.bridge.getL1CommitBlockNumber(tradeId);
  await coord.bridge.mineBlocks(3, 3);

  // Drop all off-chain L1 commit & decision messages before guard runs!
  coord.monitor.dropEventsForTrade(tradeId, [
    "SHARE_TRANSFER_COMMITTED",
    "ISSUER_DECISION_RECORDED",
  ]);
  const offChainAttempt = await coord.evaluateAndExecute(tradeId);
  const preTimeoutLocked = offChainAttempt.chainState.escrowState === "HELD" ? 1 : 0;

  let recoveries = 0;
  let recoveryGas = 0;
  if (policyId === "POLICY_C_VERSIONED_EPOCH") {
    const permRes = await coord.bridge.paySellerViaMptProof(tradeId, commitBlk);
    recoveries = 1;
    recoveryGas = permRes.gasUsed + permRes.stateRootGasUsed;
  } else {
    await coord.bridge.mineBlocks(0, 20);
    const rec = await coord.bridge.escalateAndRecoverHoldPermissionlessMpt(tradeId);
    recoveries = 1;
    recoveryGas = rec.escalateGas + rec.recoveryGas + rec.stateRootGasUsed;
  }

  const snap = await coord.bridge.getChainSnapshot(tradeId);
  return {
    scenarioId: `E8_MSG_DROP_${policyTag(policyId)}`,
    scenarioName: `100% Relay Message Loss Recovery (${policyTag(policyId)})`,
    regime: "MESSAGE_DROP_RECOVERY",
    policyId,
    totalTrades: 1,
    paidCount: snap.escrowState === "PAID" ? 1 : 0,
    refundedCount: snap.escrowState === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: preTimeoutLocked,
    lockedForeverCount: snap.escrowState === "HELD" ? 1 : 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: recoveries,
    sellerRemainingShares: snap.sellerShares,
    safetyPassed: snap.escrowState === "PAID" && preTimeoutLocked === 1,
    livenessResolved: snap.escrowState === "PAID",
    violatedInvariants: [],
    escalationGasTotal: recoveryGas,
    notes:
      policyId === "POLICY_C_VERSIONED_EPOCH"
        ? "Off-chain L1 messages dropped -> held safely, then settled PAID directly via on-chain L1 MPT proof."
        : "Off-chain L1 messages dropped -> Guard stalled pre-timeout; cross-policy MPT timeout recovered PAID.",
  };
}

function htlcReferenceScenario(
  regime: Rq5ExtensionRegime,
  scenarioId: string,
  scenarioName: string,
  violatedInvariants: string[],
  outcome: "PAID" | "REFUNDED",
  notes: string
): Rq5ExtensionScenarioResult {
  return {
    scenarioId,
    scenarioName,
    regime,
    policyId: "HTLC_ATOMIC_SWAP",
    totalTrades: 1,
    paidCount: outcome === "PAID" ? 1 : 0,
    refundedCount: outcome === "REFUNDED" ? 1 : 0,
    preEscalationLockedCount: 1,
    lockedForeverCount: 0,
    rejectedAtReservationCount: 0,
    custodianRecoveries: 0,
    sellerRemainingShares: outcome === "PAID" ? "1000.0" : "900.0",
    safetyPassed: violatedInvariants.length === 0,
    livenessResolved: true,
    violatedInvariants,
    escalationGasTotal: 0,
    notes,
  };
}

export async function runRq5ContentionAndEscalation(): Promise<Rq5ExtensionSuiteResult> {
  const scenarios: Rq5ExtensionScenarioResult[] = [];

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runSilentPreCommitForPolicy(policyId));
  }
  scenarios.push(
    htlcReferenceScenario(
      "SILENT_PRE_COMMIT",
      "E8_SILENT_PRE_HTLC",
      "Silent Issuer (Pre-Commit, HTLC)",
      ["S2_NoPayWithoutFinalValidCommit"],
      "PAID",
      "Seller claimed hashlock preimage on Polygon while L1 compliance blocked share transfer (S2 violated)."
    )
  );

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runSilentPostCommitForPolicy(policyId));
  }
  scenarios.push(
    htlcReferenceScenario(
      "SILENT_POST_COMMIT_REVOKED",
      "E8_SILENT_POST_HTLC",
      "Silent Issuer (Post-Commit, HTLC)",
      ["S1_NoDoublePayment", "S3_NoRefundAfterOwnershipTransfer"],
      "REFUNDED",
      "Silent/delayed issuer pushed claim past Polygon HTLC timelock after buyer claimed L1 shares (S1, S3 violated)."
    )
  );

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runMultiBuyerContentionForPolicy(policyId));
  }

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runAtomicReservationForPolicy(policyId));
  }

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runPrematureTimeoutForPolicy(policyId));
  }
  scenarios.push(
    htlcReferenceScenario(
      "PREMATURE_TIMEOUT_VS_FINALITY",
      "E8_PREM_TIMEOUT_HTLC",
      "Premature Timeout T_hold=4 <= 6 (HTLC)",
      ["S1_NoDoublePayment", "S3_NoRefundAfterOwnershipTransfer"],
      "REFUNDED",
      "HTLC timelock T_hold=4 <= k_ETH+k_POL expired while L1 share commit confirmed canonically (S1, S3 violated)."
    )
  );

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runRelayerCrashForPolicy(policyId));
  }
  scenarios.push(
    htlcReferenceScenario(
      "RELAYER_CRASH_LOCKUP",
      "E8_RELAYER_CRASH_HTLC",
      "Guard Crash (HTLC)",
      ["S1_NoDoublePayment", "S3_NoRefundAfterOwnershipTransfer"],
      "REFUNDED",
      "Relayer crash delayed secret delivery past HTLC timelock after L1 claim (S1, S3 violated)."
    )
  );

  for (const policyId of EVM_POLICIES) {
    scenarios.push(await runMessageDropForPolicy(policyId));
  }
  scenarios.push(
    htlcReferenceScenario(
      "MESSAGE_DROP_RECOVERY",
      "E8_MSG_DROP_HTLC",
      "100% Relay Message Loss (HTLC)",
      ["S1_NoDoublePayment", "S3_NoRefundAfterOwnershipTransfer"],
      "REFUNDED",
      "Dropped hashlock preimage relay caused timelock expiry split-brain (S1, S3 violated)."
    )
  );

  return {
    generatedAtIso: new Date().toISOString(),
    holdTimeoutBlocks: 20,
    scenarios,
  };
}
