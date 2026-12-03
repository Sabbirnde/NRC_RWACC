import type {
  CryptographicProofBundle,
  GuardDecision,
  OnChainReceipt,
} from "@rwa/shared";
import { AuditEvidenceStore } from "../audit/AuditEvidenceStore.js";
import { FinalityEventMonitor } from "../monitor/FinalityEventMonitor.js";

export interface EscrowSettlementTarget {
  paySeller(
    tradeId: string,
    authorityEpoch: number,
    evidenceHash: string,
    proof?: CryptographicProofBundle
  ): Promise<OnChainReceipt>;
  refundBuyer(
    tradeId: string,
    authorityEpoch: number,
    evidenceHash: string,
    proof?: CryptographicProofBundle
  ): Promise<OnChainReceipt>;
  recordHoldReview?(
    tradeId: string,
    authorityEpoch: number,
    ruleId: string,
    evidenceHash: string,
    proof?: CryptographicProofBundle
  ): Promise<{
    recorded: boolean;
    txHash?: string;
    blockNumber?: number;
    viaProof: boolean;
  }>;
}

/**
 * Figure 1 (Runtime Boxes 4 & 5):
 * Executes `Pay seller (valid commit)`, `Refund buyer (final abort)`, or explicit
 * on-chain `recordHoldReview` dispute checkpointing against Polygon PoS USDC Escrow,
 * captures receipts / hold checkpoints into AuditEvidenceStore, and feeds `evidence`
 * back into FinalityEventMonitor.
 */
export class EscrowExecutor {
  private readonly recordedHoldKeys = new Map<string, string>();

  constructor(
    private readonly escrowTarget: EscrowSettlementTarget,
    private readonly monitor: FinalityEventMonitor,
    private readonly auditStore: AuditEvidenceStore
  ) {}

  async execute(
    decision: GuardDecision,
    proof?: CryptographicProofBundle
  ): Promise<{
    executed: boolean;
    receipt: OnChainReceipt | null;
    held: boolean;
    holdRecordedOnChain: boolean;
  }> {
    if (decision.action === "HOLD_REVIEW") {
      const existingReceipt = this.monitor.getReceiptFeedback(decision.tradeId);
      if (existingReceipt || decision.ruleId === "R-HOLD-ALREADY-TERMINAL") {
        return {
          executed: false,
          receipt: null,
          held: true,
          holdRecordedOnChain: false,
        };
      }

      const holdKey = `${decision.authorityEpoch}:${decision.ruleId}:${decision.evidenceHash}`;
      let holdRecordedOnChain = this.recordedHoldKeys.get(decision.tradeId) === holdKey;
      if (!holdRecordedOnChain && this.escrowTarget.recordHoldReview) {
        const res = await this.escrowTarget.recordHoldReview(
          decision.tradeId,
          decision.authorityEpoch,
          decision.ruleId,
          decision.evidenceHash,
          proof
        );
        holdRecordedOnChain = res.recorded;
        if (res.recorded) {
          this.recordedHoldKeys.set(decision.tradeId, holdKey);
        }
      }

      return {
        executed: false,
        receipt: null,
        held: true,
        holdRecordedOnChain,
      };
    }

    const existing = this.monitor.getReceiptFeedback(decision.tradeId);
    if (existing) {
      return {
        executed: false,
        receipt: existing,
        held: false,
        holdRecordedOnChain: false,
      };
    }

    const receipt =
      decision.action === "PAY_SELLER"
        ? await this.escrowTarget.paySeller(
            decision.tradeId,
            decision.authorityEpoch,
            decision.evidenceHash,
            proof
          )
        : await this.escrowTarget.refundBuyer(
            decision.tradeId,
            decision.authorityEpoch,
            decision.evidenceHash,
            proof
          );

    this.auditStore.recordOnChainReceipt(receipt);
    this.monitor.ingestReceiptFeedback(receipt);

    return {
      executed: true,
      receipt,
      held: false,
      holdRecordedOnChain: false,
    };
  }
}
