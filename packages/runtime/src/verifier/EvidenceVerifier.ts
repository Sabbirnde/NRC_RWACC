import crypto from "node:crypto";
import { ethers } from "ethers";
import type {
  ChainEventEnvelope,
  CryptographicProofBundle,
  Eip712DomainInfo,
  IssuerTradeDecision,
  PolicyId,
  TradeOrder,
  VerifiedEvidence,
} from "@rwa/shared";
import { AuditEvidenceStore } from "../audit/AuditEvidenceStore.js";
import { FinalityEventMonitor } from "../monitor/FinalityEventMonitor.js";

export const EIP712_DECISION_TYPES = {
  VersionedTradeDecision: [
    { name: "tradeId", type: "bytes32" },
    { name: "buyer", type: "address" },
    { name: "seller", type: "address" },
    { name: "usdcAmount", type: "uint256" },
    { name: "authorityEpoch", type: "uint256" },
    { name: "decision", type: "uint8" },
  ],
};

export const EIP712_COMMIT_TYPES = {
  EthereumCommitAttestation: [
    { name: "tradeId", type: "bytes32" },
    { name: "commitEpoch", type: "uint256" },
    { name: "commitBlock", type: "uint256" },
    { name: "commitBlockHash", type: "bytes32" },
  ],
};

export const EIP712_NON_COMMIT_TYPES = {
  EthereumNonCommitAttestation: [
    { name: "tradeId", type: "bytes32" },
    { name: "checkedBlock", type: "uint256" },
    { name: "checkedBlockHash", type: "bytes32" },
    { name: "committed", type: "bool" },
  ],
};

function decisionToNumber(decision: IssuerTradeDecision): number {
  switch (decision) {
    case "HOLD_REVIEW":
      return 0;
    case "COMMIT_AUTHORIZED":
      return 1;
    case "ABORT_FINAL":
      return 2;
  }
}

export interface TrustedSignerConfig {
  issuerAddress: string;
  checkpointWitnessAddress: string;
}

/**
 * Figure 1 (Runtime Box 2): Evidence verifier (trade ID, authority epoch, EIP-712 signatures).
 * Cross-checks trade IDs, enforces monotonic authority epochs, verifies EIP-712 issuer
 * signatures & Ethereum commit attestations, drops reorged-out events, and logs to AuditEvidenceStore.
 */
export class EvidenceVerifier {
  private trustedSigners?: TrustedSignerConfig;

  constructor(
    private readonly monitor: FinalityEventMonitor,
    private readonly auditStore: AuditEvidenceStore,
    trustedSigners?: TrustedSignerConfig
  ) {
    this.trustedSigners = trustedSigners;
  }

  setTrustedSigners(signers: TrustedSignerConfig): void {
    this.trustedSigners = signers;
  }

  private verifyEventSignature(
    ev: ChainEventEnvelope,
    order: TradeOrder
  ): { valid: boolean; reason?: string } {
    if (!this.trustedSigners) return { valid: true };
    const domain = ev.payload.eip712Domain as Eip712DomainInfo | undefined;

    if (ev.eventType === "ISSUER_DECISION_RECORDED" && ev.payload.issuerSig) {
      if (!domain) {
        return { valid: false, reason: "Missing EIP-712 domain on signed issuer decision" };
      }
      const sig = String(ev.payload.issuerSig);
      const dec = ev.payload.decision as IssuerTradeDecision;
      try {
        const recovered = ethers.verifyTypedData(
          domain,
          EIP712_DECISION_TYPES,
          {
            tradeId: ethers.id(order.tradeId),
            buyer: order.buyer,
            seller: order.seller,
            usdcAmount: BigInt(order.usdcAmount),
            authorityEpoch: BigInt(ev.authorityEpoch),
            decision: decisionToNumber(dec),
          },
          sig
        );
        if (
          recovered.toLowerCase() !==
          this.trustedSigners.issuerAddress.toLowerCase()
        ) {
          return {
            valid: false,
            reason: `Forged EIP-712 issuer signature on ${ev.eventId}: recovered ${recovered}, expected ${this.trustedSigners.issuerAddress}`,
          };
        }
      } catch (err: any) {
        return {
          valid: false,
          reason: `Malformed EIP-712 issuer signature on ${ev.eventId}: ${err.message}`,
        };
      }

      if (dec === "ABORT_FINAL" && ev.payload.nonCommitAttestationSig) {
        const ncSig = String(ev.payload.nonCommitAttestationSig);
        const checkedBlock = BigInt(Number(ev.payload.checkedBlock ?? ev.blockNumber));
        const checkedBlockHash = String(ev.payload.checkedBlockHash ?? ev.blockHash);
        try {
          const recoveredWitness = ethers.verifyTypedData(
            domain,
            EIP712_NON_COMMIT_TYPES,
            {
              tradeId: ethers.id(order.tradeId),
              checkedBlock,
              checkedBlockHash,
              committed: false,
            },
            ncSig
          );
          if (
            recoveredWitness.toLowerCase() !==
            this.trustedSigners.checkpointWitnessAddress.toLowerCase()
          ) {
            return {
              valid: false,
              reason: `Forged EIP-712 non-commit attestation on ${ev.eventId}: recovered ${recoveredWitness}, expected ${this.trustedSigners.checkpointWitnessAddress}`,
            };
          }
        } catch (err: any) {
          return {
            valid: false,
            reason: `Malformed non-commit attestation on ${ev.eventId}: ${err.message}`,
          };
        }
      }
    }

    if (
      ev.eventType === "SHARE_TRANSFER_COMMITTED" &&
      ev.payload.commitAttestationSig
    ) {
      if (!domain) {
        return { valid: false, reason: "Missing EIP-712 domain on commit attestation" };
      }
      const sig = String(ev.payload.commitAttestationSig);
      try {
        const recovered = ethers.verifyTypedData(
          domain,
          EIP712_COMMIT_TYPES,
          {
            tradeId: ethers.id(order.tradeId),
            commitEpoch: BigInt(ev.authorityEpoch),
            commitBlock: BigInt(ev.blockNumber),
            commitBlockHash: ev.blockHash,
          },
          sig
        );
        if (
          recovered.toLowerCase() !==
          this.trustedSigners.checkpointWitnessAddress.toLowerCase()
        ) {
          return {
            valid: false,
            reason: `Forged EIP-712 commit attestation on ${ev.eventId}: recovered ${recovered}, expected ${this.trustedSigners.checkpointWitnessAddress}`,
          };
        }
      } catch (err: any) {
        return {
          valid: false,
          reason: `Malformed commit attestation on ${ev.eventId}: ${err.message}`,
        };
      }
    }

    return { valid: true };
  }

  verifyForTrade(order: TradeOrder): VerifiedEvidence {
    const rawEvents = this.monitor.getEventsForTrade(order.tradeId);
    const receiptFeedback = this.monitor.getReceiptFeedback(order.tradeId);

    const rejectedReasons: string[] = [];
    const acceptedEventIds: string[] = [];

    let latestAuthorityEpoch = order.orderEpoch;
    let buyerEligibleAtOrder = true;
    let buyerCurrentlyEligible = true;
    let sellerCurrentlyFrozen = false;
    let latestSellerFreezeEpoch = 0;
    let issuerDecision: IssuerTradeDecision | null = null;
    let issuerDecisionEpoch: number | null = null;
    let issuerDecisionFinalized = false;

    let shareTransferCommitted = false;
    let shareTransferFinalized = false;
    let shareCommitEpoch: number | null = null;
    let shareTransferBlockNumber: number | null = null;

    let escrowFunded = false;
    let escrowFundingFinalized = false;
    let hasUnfinalizedActivity = false;
    let hasReorgedEvents = false;

    const proofBundle: CryptographicProofBundle = {};

    for (const ev of rawEvents) {
      if (ev.tradeId !== order.tradeId) {
        const msg = `Trade ID mismatch on event ${ev.eventId}`;
        rejectedReasons.push(msg);
        this.auditStore.recordRejection(
          order.tradeId,
          ev.authorityEpoch,
          msg,
          ev.eventId
        );
        continue;
      }

      if (ev.reorgedOut) {
        hasReorgedEvents = true;
        const msg = `Event ${ev.eventId} (${ev.eventType}) dropped due to chain reorg`;
        rejectedReasons.push(msg);
        this.auditStore.recordRejection(
          order.tradeId,
          ev.authorityEpoch,
          msg,
          ev.eventId
        );
        continue;
      }

      if (ev.authorityEpoch < order.orderEpoch) {
        const msg = `Stale authority epoch ${ev.authorityEpoch} < orderEpoch ${order.orderEpoch}`;
        rejectedReasons.push(msg);
        this.auditStore.recordRejection(
          order.tradeId,
          ev.authorityEpoch,
          msg,
          ev.eventId
        );
        continue;
      }

      const sigCheck = this.verifyEventSignature(ev, order);
      if (!sigCheck.valid) {
        const msg = sigCheck.reason ?? `Invalid signature on ${ev.eventId}`;
        rejectedReasons.push(msg);
        this.auditStore.recordRejection(
          order.tradeId,
          ev.authorityEpoch,
          msg,
          ev.eventId
        );
        continue;
      }

      acceptedEventIds.push(ev.eventId);
      if (ev.authorityEpoch > latestAuthorityEpoch) {
        latestAuthorityEpoch = ev.authorityEpoch;
      }

      this.applyCanonicalEvent(ev, order.policyId, {
        onOrderAuthorized: (eligible) => {
          buyerEligibleAtOrder = eligible;
          buyerCurrentlyEligible = eligible;
          if (!eligible && issuerDecision === null) {
            issuerDecision = "ABORT_FINAL";
            issuerDecisionEpoch = ev.authorityEpoch;
            issuerDecisionFinalized = ev.finalized;
          } else if (eligible && issuerDecision === null) {
            issuerDecision = "COMMIT_AUTHORIZED";
            issuerDecisionEpoch = ev.authorityEpoch;
            issuerDecisionFinalized = ev.finalized;
          }
        },
        onEligibilityChanged: (eligible) => {
          buyerCurrentlyEligible = eligible;
        },
        onSellerFreezeChanged: (frozen, epoch) => {
          if (epoch >= latestSellerFreezeEpoch) {
            latestSellerFreezeEpoch = epoch;
            sellerCurrentlyFrozen = frozen;
          }
        },
        onIssuerDecision: (dec, epoch, finalized) => {
          if (ev.payload.issuerSig) {
            if (
              dec === "COMMIT_AUTHORIZED" &&
              (proofBundle.commitAuthorizedEpoch === undefined ||
                epoch >= proofBundle.commitAuthorizedEpoch)
            ) {
              proofBundle.commitAuthorizedSig = String(ev.payload.issuerSig);
              proofBundle.commitAuthorizedEpoch = epoch;
            }
            if (
              dec === "ABORT_FINAL" &&
              (proofBundle.abortFinalEpoch === undefined ||
                epoch >= proofBundle.abortFinalEpoch)
            ) {
              proofBundle.abortFinalSig = String(ev.payload.issuerSig);
              proofBundle.abortFinalEpoch = epoch;
            }
          }
          if (issuerDecisionEpoch === null || epoch >= issuerDecisionEpoch) {
            issuerDecision = dec;
            issuerDecisionEpoch = epoch;
            issuerDecisionFinalized = finalized;
            if (ev.payload.issuerSig) {
              proofBundle.issuerDecision = dec;
              proofBundle.issuerDecisionSig = String(ev.payload.issuerSig);
              proofBundle.issuerDecisionEpoch = epoch;
              proofBundle.issuerSigner = this.trustedSigners?.issuerAddress;
              proofBundle.eip712Domain = ev.payload.eip712Domain as Eip712DomainInfo;
            }
            if (dec === "ABORT_FINAL" && ev.payload.nonCommitAttestationSig) {
              proofBundle.nonCommitAttestationSig = String(
                ev.payload.nonCommitAttestationSig
              );
              proofBundle.checkedBlock = Number(
                ev.payload.checkedBlock ?? ev.blockNumber
              );
              proofBundle.checkedBlockHash = String(
                ev.payload.checkedBlockHash ?? ev.blockHash
              );
              proofBundle.checkpointWitness =
                this.trustedSigners?.checkpointWitnessAddress;
              proofBundle.eip712Domain =
                (ev.payload.eip712Domain as Eip712DomainInfo) ??
                proofBundle.eip712Domain;
            }
          }
        },
        onShareCommitted: (epoch, blockNum, finalized) => {
          shareTransferCommitted = true;
          shareCommitEpoch = epoch;
          shareTransferBlockNumber = blockNum;
          shareTransferFinalized = finalized;
          if (ev.payload.commitAttestationSig) {
            proofBundle.commitAttestationSig = String(
              ev.payload.commitAttestationSig
            );
            proofBundle.commitEpoch = epoch;
            proofBundle.commitBlock = blockNum;
            proofBundle.commitBlockHash = ev.blockHash;
            proofBundle.checkpointWitness =
              this.trustedSigners?.checkpointWitnessAddress;
            proofBundle.eip712Domain =
              (ev.payload.eip712Domain as Eip712DomainInfo) ??
              proofBundle.eip712Domain;
          }
          if (!finalized) {
            hasUnfinalizedActivity = true;
          }
        },
        onEscrowFunded: (finalized) => {
          escrowFunded = true;
          escrowFundingFinalized = finalized;
          if (!finalized) {
            hasUnfinalizedActivity = true;
          }
        },
        onUnfinalizedSeen: () => {
          hasUnfinalizedActivity = true;
        },
      });
    }

    const evidence: VerifiedEvidence = {
      evidenceId: `ev-${order.tradeId}-${crypto.randomUUID().slice(0, 8)}`,
      tradeId: order.tradeId,
      policyId: order.policyId,
      verifiedAtIso: new Date().toISOString(),
      latestAuthorityEpoch,
      orderEpoch: order.orderEpoch,
      buyerEligibleAtOrder,
      buyerCurrentlyEligible,
      sellerCurrentlyFrozen,
      issuerDecision,
      issuerDecisionEpoch,
      issuerDecisionFinalized,
      shareTransferCommitted,
      shareTransferFinalized,
      shareCommitEpoch,
      shareTransferBlockNumber,
      escrowFunded,
      escrowFundingFinalized,
      escrowTerminalReceipt: receiptFeedback ? receiptFeedback.outcome : null,
      hasUnfinalizedActivity,
      hasReorgedEvents,
      rejectedReasons,
      acceptedEventIds,
      cryptographicProof:
        Object.keys(proofBundle).length > 0 ? proofBundle : undefined,
    };

    this.auditStore.recordVerifiedEvidence(evidence);
    return evidence;
  }

  private applyCanonicalEvent(
    ev: ChainEventEnvelope,
    _policyId: PolicyId,
    handlers: {
      onOrderAuthorized: (eligibleAtOrder: boolean) => void;
      onEligibilityChanged: (eligible: boolean) => void;
      onSellerFreezeChanged: (frozen: boolean, epoch: number) => void;
      onIssuerDecision: (
        decision: IssuerTradeDecision,
        epoch: number,
        finalized: boolean
      ) => void;
      onShareCommitted: (
        epoch: number,
        blockNum: number,
        finalized: boolean
      ) => void;
      onEscrowFunded: (finalized: boolean) => void;
      onUnfinalizedSeen: () => void;
    }
  ): void {
    switch (ev.eventType) {
      case "ORDER_AUTHORIZED": {
        const eligible = Boolean(ev.payload.eligibleAtOrder ?? true);
        handlers.onOrderAuthorized(eligible);
        break;
      }
      case "BUYER_ELIGIBILITY_REVOKED": {
        handlers.onEligibilityChanged(false);
        break;
      }
      case "BUYER_ELIGIBILITY_RESTORED": {
        handlers.onEligibilityChanged(true);
        break;
      }
      case "SELLER_FROZEN": {
        handlers.onSellerFreezeChanged(true, ev.authorityEpoch);
        break;
      }
      case "SELLER_UNFROZEN": {
        handlers.onSellerFreezeChanged(false, ev.authorityEpoch);
        break;
      }
      case "ISSUER_DECISION_RECORDED": {
        const dec = ev.payload.decision as IssuerTradeDecision;
        handlers.onIssuerDecision(dec, ev.authorityEpoch, ev.finalized);
        if (!ev.finalized) handlers.onUnfinalizedSeen();
        break;
      }
      case "SHARE_TRANSFER_INITIATED": {
        if (!ev.finalized) handlers.onUnfinalizedSeen();
        break;
      }
      case "SHARE_TRANSFER_COMMITTED": {
        handlers.onShareCommitted(
          ev.authorityEpoch,
          ev.blockNumber,
          ev.finalized
        );
        break;
      }
      case "ESCROW_FUNDED": {
        handlers.onEscrowFunded(ev.finalized);
        break;
      }
      case "ON_CHAIN_RECEIPT": {
        break;
      }
    }
  }
}
