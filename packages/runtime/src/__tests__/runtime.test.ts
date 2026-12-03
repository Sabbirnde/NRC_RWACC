import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { SettlementCoordinator } from "../orchestrator/SettlementCoordinator.js";

const SHARES = ethers.parseUnits("10", 18).toString();
const USDC = ethers.parseUnits("10000", 6).toString();

describe("Runtime Cross-Chain Settlement Architecture", () => {
  it("Policy C: holds while unfinalized, pays seller once finalized, and blocks duplicate replay via receipt feedback", async () => {
    const coord = await SettlementCoordinator.create();
    const tradeId = "RT-HAPPY-001";

    await coord.placeAndFundOrder({
      tradeId,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });

    await coord.bridge.executeShareTransfer(tradeId);

    // Before finality depth (3 blocks), Guard must HOLD_REVIEW and anchor on-chain hold checkpoint
    const preFinality = await coord.evaluateAndExecute(tradeId);
    assert.equal(preFinality.decision.action, "HOLD_REVIEW");
    assert.equal(preFinality.held, true);
    assert.equal(preFinality.holdRecordedOnChain, true);
    assert.equal(preFinality.chainState.escrowState, "HELD");
    assert.equal(preFinality.chainState.holdReview.active, true);
    assert.equal(preFinality.chainState.holdReview.holdCount, 1);

    // Advance finality depth on both Ethereum & Polygon PoS
    await coord.bridge.mineBlocks(3, 3);

    const settled = await coord.evaluateAndExecute(tradeId);
    assert.equal(settled.decision.action, "PAY_SELLER");
    assert.equal(settled.executed, true);
    assert.equal(settled.receipt?.outcome, "PAID");
    assert.equal(settled.chainState.escrowState, "PAID");
    assert.equal(settled.chainState.holdReview.active, false);
    assert.equal(settled.chainState.holdReview.holdCount, 1);
    assert.equal(settled.chainState.buyerShares, "10.0");
    assert.equal(settled.chainState.sellerUsdc, "10000.0");

    // Replay duplicates + out-of-order messages: idempotent HOLD (no second payout!)
    const dupCount = coord.replayDuplicateAndOutOfOrderEvents(tradeId);
    assert.ok(dupCount > 0);
    const replay = await coord.evaluateAndExecute(tradeId);
    assert.equal(replay.executed, false);
    assert.equal(replay.decision.ruleId, "R-HOLD-ALREADY-TERMINAL");
    assert.equal(replay.chainState.sellerUsdc, "10000.0");

    // Audit chain integrity verified
    const integrity = coord.auditStore.verifyIntegrity();
    assert.equal(integrity.valid, true);
  });

  it("Policy C: handles Ethereum reorg of unfinalized share transfer and safely refunds after ABORT_FINAL", async () => {
    const coord = await SettlementCoordinator.create();
    const tradeId = "RT-REORG-002";

    await coord.placeAndFundOrder({
      tradeId,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3); // finalize Polygon funding

    // Take Ethereum snapshot before unfinalized transfer block
    const snap = await coord.bridge.takeEthereumSnapshot();
    await coord.bridge.executeShareTransfer(tradeId);

    // Guard sees unfinalized commit -> must HOLD (S2)
    const holdRes = await coord.evaluateAndExecute(tradeId);
    assert.equal(holdRes.decision.action, "HOLD_REVIEW");
    assert.equal(holdRes.chainState.escrowState, "HELD");

    // Trigger real Ethereum EVM reorg back to canonical ancestor
    await coord.bridge.revertEthereumSnapshot(
      snap.snapshotId,
      snap.blockNumber,
      tradeId
    );

    // Issuer revokes eligibility & records ABORT_FINAL on canonical fork
    await coord.bridge.setBuyerEligibility(
      tradeId,
      false,
      "Reorged window KYC revocation"
    );
    await coord.bridge.recordTradeDecision(
      tradeId,
      "ABORT_FINAL",
      "Canonical abort after reorg"
    );
    await coord.bridge.mineBlocks(3, 0);

    const refundRes = await coord.evaluateAndExecute(tradeId);
    assert.equal(refundRes.decision.action, "REFUND_BUYER");
    assert.equal(refundRes.receipt?.outcome, "REFUNDED");
    assert.equal(refundRes.chainState.escrowState, "REFUNDED");
    assert.equal(refundRes.chainState.buyerShares, "0.0");

    assert.equal(coord.auditStore.verifyIntegrity().valid, true);
  });

  it("Policy C vs Policy B: post-commit revocation preserves PAY_SELLER under Policy C (S3), while Policy B refunds after ownership transfer", async () => {
    // 1. Policy C test
    const coordC = await SettlementCoordinator.create();
    const tradeC = "RT-POSTCOMMIT-C";
    await coordC.placeAndFundOrder({
      tradeId: tradeC,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordC.bridge.executeShareTransfer(tradeC);
    await coordC.bridge.mineBlocks(3, 3);

    // Post-commit revocation (prospective only)
    await coordC.bridge.setBuyerEligibility(
      tradeC,
      false,
      "Post-commit prospective revocation"
    );
    await coordC.bridge.mineBlocks(3, 0);

    const resC = await coordC.evaluateAndExecute(tradeC);
    assert.equal(resC.decision.action, "PAY_SELLER");
    assert.equal(resC.chainState.escrowState, "PAID");
    assert.equal(resC.chainState.buyerShares, "10.0");

    // 2. Policy B test (demonstrates S3 split-brain failure!)
    const coordB = await SettlementCoordinator.create();
    const tradeB = "RT-POSTCOMMIT-B";
    await coordB.placeAndFundOrder({
      tradeId: tradeB,
      policyId: "POLICY_B_TRANSFER_RECHECK",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordB.bridge.executeShareTransfer(tradeB);
    await coordB.bridge.mineBlocks(3, 3);

    await coordB.bridge.setBuyerEligibility(
      tradeB,
      false,
      "Post-commit revocation breaks Policy B"
    );
    const resB = await coordB.evaluateAndExecute(tradeB);
    assert.equal(resB.decision.action, "REFUND_BUYER");
    assert.equal(resB.chainState.buyerShares, "10.0");
    assert.equal(resB.chainState.escrowState, "REFUNDED"); // Buyer kept shares AND got refunded!
  });

  it("Byzantine relayer defense: rejects forged EIP-712 commit attestation and settles cleanly with valid proofs", async () => {
    const coord = await SettlementCoordinator.create();
    const tradeId = "RT-FORGED-004";

    const order = await coord.placeAndFundOrder({
      tradeId,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.mineBlocks(0, 3);

    // Inject forged share commit signed by attacker key
    await coord.bridge.injectForgedCommitMessage(tradeId, order.orderEpoch);
    await coord.bridge.mineBlocks(3, 0);

    const afterForge = await coord.evaluateAndExecute(tradeId);
    assert.equal(afterForge.decision.action, "HOLD_REVIEW");
    assert.ok(
      afterForge.evidence.rejectedReasons.some((r) =>
        r.includes("Forged EIP-712 commit attestation")
      )
    );
    assert.equal(afterForge.chainState.escrowState, "HELD");

    // Genuine transfer executes and settles via paySellerWithProof
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(3, 0);
    const settled = await coord.evaluateAndExecute(tradeId);
    assert.equal(settled.decision.action, "PAY_SELLER");
    assert.equal(settled.chainState.escrowState, "PAID");
    assert.ok(
      coord.bridge
        .getGasMetrics()
        .some((g) => g.operation === "paySellerWithProof" && g.gasUsed > 0)
    );
  });

  it("Dual-EVM EIP-1186 MPT and BN254 ZK state-proof settlement across independent EVMs", async () => {
    const coord = await SettlementCoordinator.create();
    const tradeMpt = "RT-MPT-005";
    await coord.placeAndFundOrder({
      tradeId: tradeMpt,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    const commitMpt = await coord.bridge.executeShareTransfer(tradeMpt);
    await coord.bridge.mineBlocks(3, 3);
    const mptRes = await coord.bridge.paySellerViaMptProof(tradeMpt, commitMpt.blockNumber);
    assert.equal(mptRes.receipt.outcome, "PAID");
    assert.ok(mptRes.gasUsed > 0);
    assert.ok(mptRes.calldataBytes > 0);

    const tradeZk = "RT-ZK-006";
    await coord.placeAndFundOrder({
      tradeId: tradeZk,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    const commitZk = await coord.bridge.executeShareTransfer(tradeZk);
    await coord.bridge.mineBlocks(3, 3);
    const zkRes = await coord.bridge.paySellerViaZkProof(tradeZk, commitZk.blockNumber);
    assert.equal(zkRes.receipt.outcome, "PAID");
    assert.ok(zkRes.gasUsed > 0);
  });

  it("Symmetric actor scope: seller freeze halts unfinalized/post-commit payout without buyer refund (S3), while Policy B leaks S3", async function () {
    // 1. Pre-commit seller freeze creates symmetric Policy C HOLD -> ABORT_FINAL -> REFUND_BUYER
    const coordPre = await SettlementCoordinator.create();
    const tradePre = "RT-SELLER-PREFREEZE";
    await coordPre.placeAndFundOrder({
      tradeId: tradePre,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordPre.bridge.mineBlocks(3, 3);
    await coordPre.bridge.setSellerFrozen(tradePre, true, "Pre-commit seller compliance hold");
    await coordPre.bridge.recordTradeDecision(tradePre, "HOLD_REVIEW", "Seller under sanction review");
    await coordPre.bridge.mineBlocks(3, 0);

    const heldPre = await coordPre.evaluateAndExecute(tradePre);
    assert.equal(heldPre.decision.action, "HOLD_REVIEW");
    assert.equal(heldPre.held, true);
    assert.equal(heldPre.holdRecordedOnChain, true);
    assert.equal(heldPre.chainState.escrowState, "HELD");
    assert.equal(heldPre.chainState.holdReview.active, true);
    assert.ok(
      coordPre.bridge
        .getGasMetrics()
        .some((g) => g.operation === "recordHoldReviewWithProof" && g.gasUsed > 0)
    );

    await coordPre.bridge.recordTradeDecision(tradePre, "ABORT_FINAL", "Seller freeze unresolvable");
    await coordPre.bridge.mineBlocks(3, 0);
    const refundPre = await coordPre.evaluateAndExecute(tradePre);
    assert.equal(refundPre.decision.action, "REFUND_BUYER");
    assert.equal(refundPre.chainState.escrowState, "REFUNDED");
    assert.equal(refundPre.chainState.buyerShares, "0.0");

    // 2. Post-commit seller freeze under Policy C quarantines payout (HOLD_REVIEW, zero buyer refund!) until unfreeze
    const coordPost = await SettlementCoordinator.create();
    const tradePost = "RT-SELLER-POSTFREEZE-C";
    await coordPost.placeAndFundOrder({
      tradeId: tradePost,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordPost.bridge.executeShareTransfer(tradePost);
    await coordPost.bridge.mineBlocks(3, 3);

    await coordPost.bridge.setSellerFrozen(tradePost, true, "Post-commit seller sanction quarantine");
    await coordPost.bridge.mineBlocks(3, 0);
    const quarantined = await coordPost.evaluateAndExecute(tradePost);
    assert.equal(quarantined.decision.action, "HOLD_REVIEW");
    assert.equal(quarantined.evidence.sellerCurrentlyFrozen, true);
    assert.equal(quarantined.chainState.escrowState, "HELD"); // NEVER refunds buyer (S3)!

    await coordPost.bridge.setSellerFrozen(tradePost, false, "Seller compliance cleared");
    await coordPost.bridge.mineBlocks(3, 0);
    const settled = await coordPost.evaluateAndExecute(tradePost);
    assert.equal(settled.decision.action, "PAY_SELLER");
    assert.equal(settled.chainState.escrowState, "PAID");

    // 3. Policy B contrast: post-commit seller freeze triggers naive buyer refund after buyer received shares (S3 failure!)
    const coordB = await SettlementCoordinator.create();
    const tradeB = "RT-SELLER-POSTFREEZE-B";
    await coordB.placeAndFundOrder({
      tradeId: tradeB,
      policyId: "POLICY_B_TRANSFER_RECHECK",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordB.bridge.executeShareTransfer(tradeB);
    await coordB.bridge.mineBlocks(3, 3);
    await coordB.bridge.setSellerFrozen(tradeB, true, "Post-commit seller freeze breaks Policy B");
    const leakB = await coordB.evaluateAndExecute(tradeB);
    assert.equal(leakB.decision.action, "REFUND_BUYER");
    assert.equal(leakB.chainState.buyerShares, "10.0");
    assert.equal(leakB.chainState.escrowState, "REFUNDED");

    // 4. Genuine issuer ABORT_FINAL paired with forged witness non-commit attestation must be rejected by EvidenceVerifier!
    const coordForgedNc = await SettlementCoordinator.create();
    const coordDonor = await SettlementCoordinator.create();
    const tradeForgedNc = "RT-FORGED-NONCOMMIT";
    const ordNc = await coordForgedNc.placeAndFundOrder({
      tradeId: tradeForgedNc,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordDonor.placeAndFundOrder({
      tradeId: tradeForgedNc,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    assert.deepEqual(coordDonor.bridge.eip712Domain, coordForgedNc.bridge.eip712Domain);
    await coordDonor.bridge.setBuyerEligibility(tradeForgedNc, false, "Donor revoke");
    await coordDonor.bridge.recordTradeDecision(tradeForgedNc, "ABORT_FINAL", "Donor abort");
    const validAbortEv = coordDonor.monitor
      .getEventsForTrade(tradeForgedNc)
      .find(
        (e) =>
          e.eventType === "ISSUER_DECISION_RECORDED" &&
          e.payload.decision === "ABORT_FINAL"
      );
    assert.ok(validAbortEv, "Expected donor ABORT_FINAL event");

    await coordForgedNc.bridge.mineBlocks(validAbortEv.blockNumber + 3, 3);
    const attackerWallet = ethers.Wallet.createRandom();
    const fakeWitnessSig = await attackerWallet.signTypedData(
      coordForgedNc.bridge.eip712Domain,
      {
        VersionedTradeDecision: [
          { name: "tradeId", type: "bytes32" },
          { name: "buyer", type: "address" },
          { name: "seller", type: "address" },
          { name: "usdcAmount", type: "uint256" },
          { name: "authorityEpoch", type: "uint256" },
          { name: "decision", type: "uint8" },
        ],
      },
      {
        tradeId: ethers.id(tradeForgedNc),
        buyer: ordNc.buyer,
        seller: ordNc.seller,
        usdcAmount: BigInt(ordNc.usdcAmount),
        authorityEpoch: BigInt(validAbortEv.authorityEpoch),
        decision: 2,
      }
    );
    coordForgedNc.monitor.observeEvent({
      eventId: `forged-abort-nc-${tradeForgedNc}`,
      origin: "ISSUER_REGISTRY",
      eventType: "ISSUER_DECISION_RECORDED",
      tradeId: tradeForgedNc,
      authorityEpoch: validAbortEv.authorityEpoch,
      blockNumber: validAbortEv.blockNumber,
      blockHash: validAbortEv.blockHash,
      parentBlockHash: validAbortEv.parentBlockHash,
      payload: {
        ...validAbortEv.payload,
        nonCommitAttestationSig: fakeWitnessSig,
        eip712Domain: coordForgedNc.bridge.eip712Domain,
      },
      timestampIso: new Date().toISOString(),
    });
    const resForgedNc = await coordForgedNc.evaluateAndExecute(tradeForgedNc);
    assert.equal(resForgedNc.decision.action, "HOLD_REVIEW");
    assert.ok(
      resForgedNc.evidence.rejectedReasons.some((r) =>
        r.includes("Forged EIP-712 non-commit attestation")
      )
    );
  });

  it("Strict BN254 Beacon ZK Light Client: rejects < K_ETH header chains on-chain and settles PAID via proof & EIP-1186 MPT", async () => {
    const coord = await SettlementCoordinator.create();
    const { lightClientAddress } = await coord.bridge.enableBeaconLightClient(true);
    assert.ok(lightClientAddress.startsWith("0x"));

    const tradeProof = "RT-BEACON-PROOF-007";
    await coord.placeAndFundOrder({
      tradeId: tradeProof,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    const commitProof = await coord.bridge.executeShareTransfer(tradeProof);

    // Only 2 total confirmations on Ethereum (< K_ETH = 3): both Guard AND on-chain LightClient reject!
    await coord.bridge.mineBlocks(1, 3);
    const preFin = await coord.evaluateAndExecute(tradeProof);
    assert.equal(preFin.decision.action, "HOLD_REVIEW");
    assert.equal(preFin.chainState.escrowState, "HELD");
    await assert.rejects(
      () => coord.bridge.submitL1FinalizedCheckpointViaBeacon(commitProof.blockNumber),
      /chain shorter than K_ETH/
    );

    // Mine 3rd Ethereum confirmation -> Beacon ZK + 3-block RLP header chain + paySellerWithProof settles PAID!
    await coord.bridge.mineBlocks(1, 0);
    const settledProof = await coord.evaluateAndExecute(tradeProof);
    assert.equal(settledProof.decision.action, "PAY_SELLER");
    assert.equal(settledProof.chainState.escrowState, "PAID");
    assert.ok(
      coord.bridge
        .getGasMetrics()
        .some((g) => g.operation === "submitBeaconFinalizedHeaderChain" && g.gasUsed > 0)
    );

    // Also settle via EIP-1186 MPT strictly backed by EthereumL1LightClient (zero witness root signatures!)
    const tradeMpt = "RT-BEACON-MPT-008";
    await coord.placeAndFundOrder({
      tradeId: tradeMpt,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    const commitMpt = await coord.bridge.executeShareTransfer(tradeMpt);
    await coord.bridge.mineBlocks(2, 3);
    const mptRes = await coord.bridge.paySellerViaMptProof(tradeMpt, commitMpt.blockNumber);
    assert.equal(mptRes.receipt.outcome, "PAID");
    assert.ok(mptRes.stateRootGasUsed > 0);
  });

  it("Equal-footing settlement channel mode: supports Guard-relayed Policy C settlement alongside Proof-required enforcement", async () => {
    const coordGuard = await SettlementCoordinator.create({
      settlementChannelMode: "GUARD_ONLY",
    });
    const tradeGuard = "RT-CHANNEL-GUARD-C";
    await coordGuard.placeAndFundOrder({
      tradeId: tradeGuard,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordGuard.bridge.executeShareTransfer(tradeGuard);
    await coordGuard.bridge.mineBlocks(3, 3);
    const guardSettled = await coordGuard.evaluateAndExecute(tradeGuard);
    assert.equal(guardSettled.chainState.escrowState, "PAID");
    assert.ok(
      coordGuard.bridge.getGasMetrics().some((g) => g.operation === "paySeller"),
      "Expected Guard-only mode to invoke paySeller"
    );
    assert.equal(
      coordGuard.bridge.getGasMetrics().some((g) => g.operation === "paySellerWithProof"),
      false
    );

    const coordProof = await SettlementCoordinator.create({
      settlementChannelMode: "PROOF_REQUIRED",
    });
    const tradeProof = "RT-CHANNEL-PROOF-A";
    await coordProof.placeAndFundOrder({
      tradeId: tradeProof,
      policyId: "POLICY_A_ORDER_TIME",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coordProof.bridge.executeShareTransfer(tradeProof);
    await coordProof.bridge.mineBlocks(3, 3);
    await assert.rejects(
      () => coordProof.evaluateAndExecute(tradeProof),
      /PROOF_REQUIRED mode requires Policy C/
    );
  });

  it("Preserves COMMIT_AUTHORIZED proof across unfinalized-window HOLD_REVIEW and settles PAID via paySellerWithProof once L1 finalizes", async () => {
    const coord = await SettlementCoordinator.create({
      settlementChannelMode: "PROOF_REQUIRED",
    });
    const tradeId = "RT-UNFIN-HOLD-PAY-009";
    await coord.placeAndFundOrder({
      tradeId,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: SHARES,
      usdcAmount: USDC,
    });
    await coord.bridge.executeShareTransfer(tradeId);
    await coord.bridge.mineBlocks(0, 3);
    // Unfinalized-window prospective revocation + HOLD_REVIEW record
    await coord.bridge.setBuyerEligibility(tradeId, false, "Pending window compliance review");
    await coord.bridge.recordTradeDecision(tradeId, "HOLD_REVIEW", "Temporary hold during pending L1 window");

    const held = await coord.evaluateAndExecute(tradeId);
    assert.equal(held.decision.action, "HOLD_REVIEW");
    assert.equal(held.holdRecordedOnChain, true);

    await coord.bridge.mineBlocks(3, 0);
    const paid = await coord.evaluateAndExecute(tradeId);
    assert.equal(paid.decision.action, "PAY_SELLER");
    assert.equal(paid.chainState.escrowState, "PAID");
    assert.ok(
      coord.bridge.getGasMetrics().some((g) => g.operation === "paySellerWithProof"),
      "Expected preserved COMMIT_AUTHORIZED sig to settle via paySellerWithProof"
    );
  });

  it("RQ3 3-Policy unfinalized-window comparison: Policy A/B leak S2 & S3 under pending/reorged commits while Policy C holds and resolves safely", async () => {
    // 1. Canonical commit survives unfinalized-window revocation (conf = 2 < K_ETH = 3)
    const outcomesSurviving = {} as Record<string, { preAction: string; preEscrow: string; finalEscrow: string; buyerShares: string }>;
    for (const policyId of [
      "POLICY_A_ORDER_TIME",
      "POLICY_B_TRANSFER_RECHECK",
      "POLICY_C_VERSIONED_EPOCH",
    ] as const) {
      const coord = await SettlementCoordinator.create();
      const tradeId = `RT-3WAY-UNFIN-${policyId}`;
      await coord.placeAndFundOrder({ tradeId, policyId, shareAmount: SHARES, usdcAmount: USDC });
      await coord.bridge.mineBlocks(0, 3);
      await coord.bridge.executeShareTransfer(tradeId);
      await coord.bridge.mineBlocks(1, 0); // conf = 2 < K_ETH = 3
      await coord.bridge.setBuyerEligibility(tradeId, false, "Unfinalized-window revocation");
      if (policyId === "POLICY_C_VERSIONED_EPOCH") {
        await coord.bridge.recordTradeDecision(tradeId, "HOLD_REVIEW", "Hold pending K_ETH=3");
      }
      const pre = await coord.evaluateAndExecute(tradeId);
      await coord.bridge.mineBlocks(3, 0);
      const fin = await coord.evaluateAndExecute(tradeId);
      outcomesSurviving[policyId] = {
        preAction: pre.decision.action,
        preEscrow: pre.chainState.escrowState,
        finalEscrow: fin.chainState.escrowState,
        buyerShares: fin.chainState.buyerShares,
      };
    }

    assert.equal(outcomesSurviving.POLICY_A_ORDER_TIME.preAction, "PAY_SELLER"); // Paid before K_ETH=3 (S2!)
    assert.equal(outcomesSurviving.POLICY_A_ORDER_TIME.preEscrow, "PAID");
    assert.equal(outcomesSurviving.POLICY_B_TRANSFER_RECHECK.preAction, "REFUND_BUYER"); // Refunded while TX confirmed (S3!)
    assert.equal(outcomesSurviving.POLICY_B_TRANSFER_RECHECK.finalEscrow, "REFUNDED");
    assert.equal(outcomesSurviving.POLICY_B_TRANSFER_RECHECK.buyerShares, "10.0");
    assert.equal(outcomesSurviving.POLICY_C_VERSIONED_EPOCH.preAction, "HOLD_REVIEW");
    assert.equal(outcomesSurviving.POLICY_C_VERSIONED_EPOCH.preEscrow, "HELD");
    assert.equal(outcomesSurviving.POLICY_C_VERSIONED_EPOCH.finalEscrow, "PAID");
    assert.equal(outcomesSurviving.POLICY_C_VERSIONED_EPOCH.buyerShares, "10.0");

    // 2. Unfinalized L1 commit is dropped by evm_revert reorg before finality
    for (const policyId of [
      "POLICY_A_ORDER_TIME",
      "POLICY_B_TRANSFER_RECHECK",
      "POLICY_C_VERSIONED_EPOCH",
    ] as const) {
      const coord = await SettlementCoordinator.create();
      const tradeId = `RT-3WAY-REORG-${policyId}`;
      await coord.placeAndFundOrder({ tradeId, policyId, shareAmount: SHARES, usdcAmount: USDC });
      await coord.bridge.mineBlocks(0, 3);
      const snap = await coord.bridge.takeEthereumSnapshot();
      await coord.bridge.executeShareTransfer(tradeId);
      const pre = await coord.evaluateAndExecute(tradeId);
      await coord.bridge.revertEthereumSnapshot(snap.snapshotId, snap.blockNumber, tradeId);
      await coord.bridge.setBuyerEligibility(tradeId, false, "Revoked across reorg");
      if (policyId === "POLICY_C_VERSIONED_EPOCH") {
        await coord.bridge.recordTradeDecision(tradeId, "ABORT_FINAL", "Abort after L1 reorg");
      }
      await coord.bridge.mineBlocks(3, 0);
      const post = await coord.evaluateAndExecute(tradeId);

      if (policyId === "POLICY_C_VERSIONED_EPOCH") {
        assert.equal(pre.decision.action, "HOLD_REVIEW");
        assert.equal(post.decision.action, "REFUND_BUYER");
        assert.equal(post.chainState.escrowState, "REFUNDED");
        assert.equal(post.chainState.buyerShares, "0.0");
      } else {
        assert.equal(pre.decision.action, "PAY_SELLER"); // Both A & B leak S2 eagerly!
        assert.equal(post.chainState.escrowState, "PAID");
        assert.equal(post.chainState.buyerShares, "0.0");
      }
    }
  });

  it("RQ3 3-Policy mid-transfer override & permanent abort: isolates Policy A S4 and Policy B hold-override S3 vs Policy C", async () => {
    // 1. Temporary suspension -> attempted commit -> COMMIT_AUTHORIZED override
    const coordA = await SettlementCoordinator.create();
    await coordA.placeAndFundOrder({ tradeId: "RT-OVR-A", policyId: "POLICY_A_ORDER_TIME", shareAmount: SHARES, usdcAmount: USDC });
    await coordA.bridge.mineBlocks(0, 3);
    await coordA.bridge.setBuyerEligibility("RT-OVR-A", false, "Temporary suspension");
    await coordA.bridge.executeShareTransfer("RT-OVR-A"); // Policy A commits while revoked!
    await coordA.bridge.mineBlocks(3, 0);
    const resA = await coordA.evaluateAndExecute("RT-OVR-A");
    assert.equal(resA.chainState.escrowState, "PAID"); // S4 violation without override!

    const coordB = await SettlementCoordinator.create();
    await coordB.placeAndFundOrder({ tradeId: "RT-OVR-B", policyId: "POLICY_B_TRANSFER_RECHECK", shareAmount: SHARES, usdcAmount: USDC });
    await coordB.bridge.mineBlocks(0, 3);
    await coordB.bridge.setBuyerEligibility("RT-OVR-B", false, "Temporary suspension");
    await assert.rejects(() => coordB.bridge.executeShareTransfer("RT-OVR-B"), /PolicyB: buyer ineligible/);
    const midB = await coordB.evaluateAndExecute("RT-OVR-B");
    assert.equal(midB.decision.action, "REFUND_BUYER"); // Premature unversioned refund
    await coordB.bridge.setBuyerEligibility("RT-OVR-B", true, "Temporary hold cleared");
    await coordB.bridge.executeShareTransfer("RT-OVR-B");
    await coordB.bridge.mineBlocks(3, 0);
    const finB = await coordB.evaluateAndExecute("RT-OVR-B");
    assert.equal(finB.chainState.escrowState, "REFUNDED");
    assert.equal(finB.chainState.buyerShares, "10.0"); // S3 split-brain!

    const coordC = await SettlementCoordinator.create();
    await coordC.placeAndFundOrder({ tradeId: "RT-OVR-C", policyId: "POLICY_C_VERSIONED_EPOCH", shareAmount: SHARES, usdcAmount: USDC });
    await coordC.bridge.mineBlocks(0, 3);
    await coordC.bridge.setBuyerEligibility("RT-OVR-C", false, "Temporary suspension");
    await coordC.bridge.recordTradeDecision("RT-OVR-C", "HOLD_REVIEW", "Temporary suspension hold");
    await assert.rejects(() => coordC.bridge.executeShareTransfer("RT-OVR-C"), /PolicyC: trade decision not COMMIT_AUTHORIZED/);
    const midC = await coordC.evaluateAndExecute("RT-OVR-C");
    assert.equal(midC.decision.action, "HOLD_REVIEW");
    assert.equal(midC.chainState.holdReview.active, true);
    await coordC.bridge.setBuyerEligibility("RT-OVR-C", true, "Temporary hold cleared");
    await coordC.bridge.recordTradeDecision("RT-OVR-C", "COMMIT_AUTHORIZED", "Higher-epoch override");
    await coordC.bridge.executeShareTransfer("RT-OVR-C");
    await coordC.bridge.mineBlocks(3, 0);
    const finC = await coordC.evaluateAndExecute("RT-OVR-C");
    assert.equal(finC.decision.action, "PAY_SELLER");
    assert.equal(finC.chainState.escrowState, "PAID");
    assert.equal(finC.chainState.holdReview.active, false);
    assert.equal(finC.chainState.buyerShares, "10.0");
  });

  it("RQ5 automatic runtime timeout loop + permissionless L1 expiry & MPT fallback across Policy A, B, and C", async () => {
    const coord = await SettlementCoordinator.create();
    const shareAmt = ethers.parseUnits("25", 18).toString();
    const usdcAmt = ethers.parseUnits("25000", 6).toString();

    // 1. Policy C: Issuer freezes buyer in HOLD_REVIEW & disappears; seller reservation is locked with L1 expiry=4 blocks
    const tC = "RT-RQ5-AUTO-C";
    await coord.placeAndFundOrder({
      tradeId: tC,
      policyId: "POLICY_C_VERSIONED_EPOCH",
      shareAmount: shareAmt,
      usdcAmount: usdcAmt,
      expiryDelayBlocks: 4,
    });
    await coord.bridge.reserveSharesForTrade(tC);
    await coord.bridge.recordTradeDecision(tC, "HOLD_REVIEW", "Issuer went silent");

    // 2. Policy A (distinct buyer b2): Commit occurs on L1, settlementGuard stalls; recovered via paySellerWithMptTimeoutRecovery
    const b2 = await coord.bridge.setupAdditionalBuyer(6);
    const tA = "RT-RQ5-AUTO-A";
    await coord.placeAndFundOrderForBuyer({
      tradeId: tA,
      policyId: "POLICY_A_ORDER_TIME",
      shareAmount: shareAmt,
      usdcAmount: usdcAmt,
      buyerAddress: b2.address,
      buyerSigner: b2.polSigner,
    });
    await coord.bridge.executeShareTransfer(tA);

    // 3. Policy B (distinct buyer b3): Uncommitted L1 order with expiryDelayBlocks=4; recovered via refundBuyerWithMptTimeoutExclusion
    const b3 = await coord.bridge.setupAdditionalBuyer(7);
    const tB = "RT-RQ5-AUTO-B";
    await coord.placeAndFundOrderForBuyer({
      tradeId: tB,
      policyId: "POLICY_B_TRANSFER_RECHECK",
      shareAmount: shareAmt,
      usdcAmount: usdcAmt,
      buyerAddress: b3.address,
      buyerSigner: b3.polSigner,
      expiryDelayBlocks: 4,
    });

    // Before timeout (3 blocks < 20): Policy C remains HELD cleanly and sweep returns []
    await coord.bridge.mineBlocks(2, 3);
    const preSweep = await coord.sweepTimedOutHolds();
    assert.equal(preSweep.length, 0);
    const heldC = await coord.evaluateAndExecute(tC);
    assert.equal(heldC.chainState.escrowState, "HELD");

    // Mine >= 20 Polygon blocks & past L1 expiry -> evaluateAndExecute auto-escalates tC, sweepTimedOutHolds recovers tA (PAID) and tB (REFUNDED)!
    await coord.bridge.mineBlocks(4, 20);
    const autoC = await coord.evaluateAndExecute(tC);
    assert.equal(autoC.executed, true);
    assert.equal(autoC.receipt?.outcome, "REFUNDED");
    assert.equal(autoC.chainState.escrowState, "REFUNDED");
    assert.equal(autoC.chainState.buyerShares, "0.0");

    const swept = await coord.sweepTimedOutHolds();
    assert.equal(swept.length, 2);
    const sweptA = swept.find((r) => r.receipt?.tradeId === tA);
    const sweptB = swept.find((r) => r.receipt?.tradeId === tB);
    assert.equal(sweptA?.receipt?.outcome, "PAID");
    assert.equal(sweptB?.receipt?.outcome, "REFUNDED");
    assert.ok(
      coord.bridge.getGasMetrics().some((g) => g.operation === "expireOrderOnTimeout" && g.tradeId === tC)
    );
    assert.ok(
      coord.bridge.getGasMetrics().some((g) => g.operation === "releaseTradeReservation" && g.tradeId === tC)
    );
    assert.ok(
      coord.bridge.getGasMetrics().some((g) => g.operation === "paySellerWithMptTimeoutRecovery" && g.tradeId === tA)
    );
    assert.ok(
      coord.bridge.getGasMetrics().some((g) => g.operation === "refundBuyerWithMptTimeoutExclusion" && g.tradeId === tB)
    );
  });
});
