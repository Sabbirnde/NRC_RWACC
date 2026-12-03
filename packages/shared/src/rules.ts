import crypto from "node:crypto";
import type {
  AcceptedDecisionRulesArtifact,
  GuardAction,
  GuardDecision,
  SettlementConfig,
  VerifiedEvidence,
} from "./types.js";

export function computeEvidenceHash(evidence: VerifiedEvidence): string {
  const canonical = JSON.stringify({
    tradeId: evidence.tradeId,
    policyId: evidence.policyId,
    orderEpoch: evidence.orderEpoch,
    latestAuthorityEpoch: evidence.latestAuthorityEpoch,
    buyerEligibleAtOrder: evidence.buyerEligibleAtOrder,
    buyerCurrentlyEligible: evidence.buyerCurrentlyEligible,
    sellerCurrentlyFrozen: evidence.sellerCurrentlyFrozen,
    issuerDecision: evidence.issuerDecision,
    issuerDecisionEpoch: evidence.issuerDecisionEpoch,
    issuerDecisionFinalized: evidence.issuerDecisionFinalized,
    shareTransferCommitted: evidence.shareTransferCommitted,
    shareTransferFinalized: evidence.shareTransferFinalized,
    shareCommitEpoch: evidence.shareCommitEpoch,
    escrowFunded: evidence.escrowFunded,
    escrowFundingFinalized: evidence.escrowFundingFinalized,
  });
  return "0x" + crypto.createHash("sha256").update(canonical).digest("hex");
}

export function buildAcceptedDecisionRulesArtifact(
  config: SettlementConfig,
  tlcSummaryOverride?: AcceptedDecisionRulesArtifact["tlcVerificationSummary"]
): AcceptedDecisionRulesArtifact {
  const tlcVerificationSummary: AcceptedDecisionRulesArtifact["tlcVerificationSummary"] =
    tlcSummaryOverride ?? {
      policyA: {
        safetyPassed: false,
        violatedProperties: [
          "S2_NoPayWithoutFinalValidCommit",
          "S4_IssuerAuthorizationCompliance",
        ],
        summary:
          "Order-time check allows unfinalized/reorged payout (S2) as well as share commit and seller payout after mid-flight buyer eligibility revocation (S4).",
      },
      policyB: {
        safetyPassed: false,
        violatedProperties: [
          "S2_NoPayWithoutFinalValidCommit",
          "S3_NoRefundAfterOwnershipTransfer",
        ],
        summary:
          "Unversioned transfer-time re-check pays eagerly on unfinalized/reorged commits (S2) and refunds buyer on delayed/post-commit/hold-override revocations after canonical transfer (S3).",
      },
      policyC: {
        safetyPassed: true,
        conditionalLivenessPassed: true,
        verifiedProperties: ["S1", "S2", "S3", "S4", "S5", "L1"],
        summary:
          "Versioned trade-bound authority-epoch decision record combined with Ethereum finality satisfies S1-S5 and conditional liveness L1.",
      },
    };

  return {
    version: "1.0.0",
    generatedAtIso: new Date().toISOString(),
    recommendedPolicy: config.issuerPolicy.defaultPolicy,
    sourceConfigVersion: config.version,
    finalityRequirements: {
      ethereumFinalityDepthBlocks:
        config.routeConfig.assetChain.finalityDepthBlocks,
      polygonPosFinalityDepthBlocks:
        config.routeConfig.escrowChain.finalityDepthBlocks,
      requireFinalizedCommitForPay: true,
      requireFinalizedAbortAndNoShareCommitForRefund: true,
    },
    livenessConditions: {
      requireBoundedChainFinality: true,
      requireEventualMessageDelivery: true,
      requireBoundedIssuerResolution: true,
      maxHoldReviewWindowBlocks:
        config.routeConfig.messaging.maxHoldReviewWindowBlocks,
    },
    tlcVerificationSummary,
    rules: [
      {
        ruleId: "R-HOLD-ALREADY-TERMINAL",
        action: "HOLD_REVIEW",
        label: "Idempotent Terminal Guard",
        description:
          "If an on-chain PAID or REFUNDED receipt already exists for tradeId, ignore duplicate/late triggers and emit no second escrow execution.",
        requiredSafetyProperties: ["S1", "S5"],
        appliesToPolicies: [
          "POLICY_A_ORDER_TIME",
          "POLICY_B_TRANSFER_RECHECK",
          "POLICY_C_VERSIONED_EPOCH",
        ],
      },
      {
        ruleId: "R-HOLD-UNFUNDED-OR-UNFINALIZED",
        action: "HOLD_REVIEW",
        label: "Finality & Funding Gate",
        description:
          "Hold funds when Polygon PoS escrow is not finalized or Ethereum events remain unfinalized / subject to reorg.",
        requiredSafetyProperties: ["S2", "S3", "S5"],
        appliesToPolicies: ["POLICY_C_VERSIONED_EPOCH"],
      },
      {
        ruleId: "R-PAY-VERSIONED-COMMIT",
        action: "PAY_SELLER",
        label: "Pay Seller (Finalized Valid Commit)",
        description:
          "Under Policy C, pay seller when escrow is finalized, Ethereum share transfer is finalized under a valid authorized epoch (>= orderEpoch), and no finalized ABORT_FINAL preceded commit.",
        requiredSafetyProperties: ["S1", "S2", "S4", "S5"],
        appliesToPolicies: ["POLICY_C_VERSIONED_EPOCH"],
      },
      {
        ruleId: "R-REFUND-FINAL-ABORT",
        action: "REFUND_BUYER",
        label: "Refund Buyer (Finalized Abort, No Share Commit)",
        description:
          "Under Policy C, refund buyer only when finalized issuer ABORT_FINAL exists at epoch >= orderEpoch AND finalized Ethereum state proves share ownership did NOT transfer.",
        requiredSafetyProperties: ["S1", "S3", "S4", "S5"],
        appliesToPolicies: ["POLICY_C_VERSIONED_EPOCH"],
      },
      {
        ruleId: "R-HOLD-UNRESOLVED",
        action: "HOLD_REVIEW",
        label: "Hold / Review (Unresolved Authority or Ambiguity)",
        description:
          "Hold USDC safely in escrow whenever authority decision is HOLD_REVIEW, missing, stale-epoch, or conflicting with unfinalized chain state.",
        requiredSafetyProperties: ["S1", "S2", "S3", "S4", "S5"],
        appliesToPolicies: [
          "POLICY_A_ORDER_TIME",
          "POLICY_B_TRANSFER_RECHECK",
          "POLICY_C_VERSIONED_EPOCH",
        ],
      },
    ],
  };
}

export function evaluateDecisionWithRules(
  evidence: VerifiedEvidence,
  acceptedRules: AcceptedDecisionRulesArtifact
): GuardDecision {
  const evidenceHash = computeEvidenceHash(evidence);
  const makeDecision = (
    action: GuardAction,
    ruleId: string,
    reason: string
  ): GuardDecision => ({
    decisionId: `dec-${evidence.tradeId}-${evidence.latestAuthorityEpoch}-${action}`,
    tradeId: evidence.tradeId,
    policyId: evidence.policyId,
    action,
    ruleId,
    reason,
    authorityEpoch: evidence.latestAuthorityEpoch,
    evidenceHash,
    decidedAtIso: new Date().toISOString(),
  });

  if (evidence.escrowTerminalReceipt !== null) {
    return makeDecision(
      "HOLD_REVIEW",
      "R-HOLD-ALREADY-TERMINAL",
      `Idempotent stop: escrow already finalized with receipt ${evidence.escrowTerminalReceipt}.`
    );
  }

  if (!evidence.escrowFunded || !evidence.escrowFundingFinalized) {
    return makeDecision(
      "HOLD_REVIEW",
      "R-HOLD-UNFUNDED-OR-UNFINALIZED",
      "Polygon PoS USDC escrow funding is absent or awaiting finality."
    );
  }

  if (evidence.policyId === "POLICY_A_ORDER_TIME") {
    // Baseline Policy A: checks order-time eligibility only; ignores mid-flight revocation!
    if (evidence.shareTransferCommitted && evidence.buyerEligibleAtOrder) {
      return makeDecision(
        "PAY_SELLER",
        "R-POLICY-A-ORDER-SNAPSHOT-PAY",
        "Policy A: buyer was eligible at order placement and share transfer committed (mid-flight revocation ignored)."
      );
    }
    if (!evidence.buyerEligibleAtOrder) {
      return makeDecision(
        "REFUND_BUYER",
        "R-POLICY-A-ORDER-INELIGIBLE-REFUND",
        "Policy A: buyer was ineligible at order placement."
      );
    }
    return makeDecision(
      "HOLD_REVIEW",
      "R-HOLD-UNRESOLVED",
      "Policy A: awaiting share transfer or order resolution."
    );
  }

  if (evidence.policyId === "POLICY_B_TRANSFER_RECHECK") {
    // Baseline Policy B: re-checks live current eligibility/freeze without trade-bound epoch versioning or finality gating!
    if (!evidence.buyerCurrentlyEligible || evidence.sellerCurrentlyFrozen) {
      return makeDecision(
        "REFUND_BUYER",
        "R-POLICY-B-LIVE-RECHECK-REFUND",
        "Policy B: live buyer ineligibility or seller freeze at escrow evaluation triggers refund without checking finalized share transfer precedence."
      );
    }
    if (evidence.shareTransferCommitted) {
      return makeDecision(
        "PAY_SELLER",
        "R-POLICY-B-LIVE-RECHECK-PAY",
        "Policy B: buyer currently eligible and share transfer event observed."
      );
    }
    return makeDecision(
      "HOLD_REVIEW",
      "R-HOLD-UNRESOLVED",
      "Policy B: awaiting transfer commit or eligibility resolution."
    );
  }

  // Proposed Policy C: Versioned Authority-Epoch Decision Record + Finality Awareness
  if (
    acceptedRules.finalityRequirements.requireFinalizedCommitForPay &&
    evidence.hasUnfinalizedActivity &&
    !evidence.shareTransferFinalized &&
    !(evidence.issuerDecision === "ABORT_FINAL" && evidence.issuerDecisionFinalized)
  ) {
    return makeDecision(
      "HOLD_REVIEW",
      "R-HOLD-UNFUNDED-OR-UNFINALIZED",
      "Policy C: Ethereum activity is unfinalized (or recovering from reorg); holding until finality depth is reached."
    );
  }

  // Once Ethereum share transfer is finalized under a valid commit epoch, pay seller even if a later epoch revoked buyer eligibility for future trades.
  if (
    evidence.shareTransferCommitted &&
    evidence.shareTransferFinalized &&
    evidence.shareCommitEpoch !== null &&
    evidence.shareCommitEpoch >= evidence.orderEpoch
  ) {
    const preCommitAbort =
      evidence.issuerDecision === "ABORT_FINAL" &&
      evidence.issuerDecisionFinalized &&
      evidence.issuerDecisionEpoch !== null &&
      evidence.issuerDecisionEpoch <= evidence.shareCommitEpoch;

    if (preCommitAbort) {
      return makeDecision(
        "HOLD_REVIEW",
        "R-HOLD-UNRESOLVED",
        "Policy C anomaly hold: finalized pre-commit ABORT_FINAL conflicts with finalized share transfer; escalates to manual review without double settlement."
      );
    }

    if (evidence.sellerCurrentlyFrozen) {
      return makeDecision(
        "HOLD_REVIEW",
        "R-HOLD-UNRESOLVED",
        "Policy C symmetric compliance quarantine: canonical Ethereum share commit is finalized (S3 preserves no buyer refund), holding payout pending seller unfreeze or custodian clearance."
      );
    }

    return makeDecision(
      "PAY_SELLER",
      "R-PAY-VERSIONED-COMMIT",
      `Policy C: finalized share transfer committed at authorized epoch ${evidence.shareCommitEpoch} (S1-S5 satisfied).`
    );
  }

  // If no share transfer occurred/finalized and issuer issued a finalized ABORT_FINAL decision at epoch >= orderEpoch:
  if (
    !evidence.shareTransferCommitted &&
    !evidence.hasUnfinalizedActivity &&
    evidence.issuerDecision === "ABORT_FINAL" &&
    evidence.issuerDecisionFinalized &&
    evidence.issuerDecisionEpoch !== null &&
    evidence.issuerDecisionEpoch >= evidence.orderEpoch
  ) {
    return makeDecision(
      "REFUND_BUYER",
      "R-REFUND-FINAL-ABORT",
      `Policy C: finalized ABORT_FINAL at authority epoch ${evidence.issuerDecisionEpoch} with confirmed no share transfer.`
    );
  }

  return makeDecision(
    "HOLD_REVIEW",
    "R-HOLD-UNRESOLVED",
    "Policy C: outcome unresolved (awaiting finalized Ethereum share transfer or finalized issuer decision record)."
  );
}
