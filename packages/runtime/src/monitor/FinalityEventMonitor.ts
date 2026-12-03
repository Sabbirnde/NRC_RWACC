import type {
  AcceptedDecisionRulesArtifact,
  ChainEventEnvelope,
  ChainOrigin,
  OnChainReceipt,
} from "@rwa/shared";

export interface MonitorChainHeads {
  ETHEREUM: number;
  POLYGON_POS: number;
  ISSUER_REGISTRY: number;
}

/**
 * Figure 1 (Runtime Box 1): Finality-aware event monitor.
 * Consumes `decision rules` finality depths, tracks block confirmations per chain,
 * isolates unfinalized / reorged-out events, deduplicates repeated deliveries,
 * and ingests `evidence` feedback from On-chain receipts (PAID / REFUNDED).
 */
export class FinalityEventMonitor {
  private readonly ethFinalityDepth: number;
  private readonly polygonFinalityDepth: number;
  private readonly heads: MonitorChainHeads = {
    ETHEREUM: 0,
    POLYGON_POS: 0,
    ISSUER_REGISTRY: 0,
  };
  private readonly eventsById = new Map<string, ChainEventEnvelope>();
  private readonly eventOrder: string[] = [];
  private readonly eventIdsByTrade = new Map<string, string[]>();
  private readonly eventIdsByOrigin = new Map<ChainOrigin, string[]>([
    ["ETHEREUM", []],
    ["POLYGON_POS", []],
    ["ISSUER_REGISTRY", []],
  ]);
  private readonly receiptsFeedback = new Map<string, OnChainReceipt>();

  constructor(acceptedRules: AcceptedDecisionRulesArtifact) {
    this.ethFinalityDepth =
      acceptedRules.finalityRequirements.ethereumFinalityDepthBlocks;
    this.polygonFinalityDepth =
      acceptedRules.finalityRequirements.polygonPosFinalityDepthBlocks;
  }

  getFinalityDepth(origin: ChainOrigin): number {
    if (origin === "POLYGON_POS") return this.polygonFinalityDepth;
    return this.ethFinalityDepth;
  }

  getChainHeads(): MonitorChainHeads {
    return { ...this.heads };
  }

  advanceHead(origin: ChainOrigin, newHeadBlock: number): void {
    if (newHeadBlock > this.heads[origin]) {
      this.heads[origin] = newHeadBlock;
    }
    this.recomputeFinality(origin);
    if (origin === "ETHEREUM") {
      // Issuer registry resides on Ethereum in this deployment model
      if (newHeadBlock > this.heads.ISSUER_REGISTRY) {
        this.heads.ISSUER_REGISTRY = newHeadBlock;
      }
      this.recomputeFinality("ISSUER_REGISTRY");
    }
  }

  private recomputeFinality(origin: ChainOrigin): void {
    const depth = this.getFinalityDepth(origin);
    const head = this.heads[origin];
    const ids = this.eventIdsByOrigin.get(origin) ?? [];
    for (const id of ids) {
      const ev = this.eventsById.get(id);
      if (!ev || ev.reorgedOut) continue;
      const conf = Math.max(0, head - ev.blockNumber + 1);
      ev.confirmations = conf;
      ev.finalized = conf >= depth;
    }
  }

  /**
   * Observes an event (supports out-of-order and duplicate arrival).
   */
  observeEvent(
    raw: Omit<ChainEventEnvelope, "confirmations" | "finalized" | "reorgedOut" | "deliveryCount">
  ): { event: ChainEventEnvelope; isDuplicate: boolean } {
    const existing = this.eventsById.get(raw.eventId);
    if (existing) {
      existing.deliveryCount += 1;
      return { event: { ...existing }, isDuplicate: true };
    }

    if (raw.blockNumber > this.heads[raw.origin]) {
      this.heads[raw.origin] = raw.blockNumber;
    }
    if (raw.origin === "ETHEREUM" && raw.blockNumber > this.heads.ISSUER_REGISTRY) {
      this.heads.ISSUER_REGISTRY = raw.blockNumber;
    }

    const depth = this.getFinalityDepth(raw.origin);
    const confirmations = Math.max(
      1,
      this.heads[raw.origin] - raw.blockNumber + 1
    );
    const stored: ChainEventEnvelope = {
      ...raw,
      confirmations,
      finalized: confirmations >= depth,
      reorgedOut: false,
      deliveryCount: 1,
    };
    this.eventsById.set(raw.eventId, stored);
    this.eventOrder.push(raw.eventId);
    const tradeList = this.eventIdsByTrade.get(raw.tradeId);
    if (tradeList) tradeList.push(raw.eventId);
    else this.eventIdsByTrade.set(raw.tradeId, [raw.eventId]);
    this.eventIdsByOrigin.get(raw.origin)?.push(raw.eventId);
    this.recomputeFinality(raw.origin);
    return { event: { ...stored }, isDuplicate: false };
  }

  /**
   * Simulates / handles a blockchain reorganization that rolls back unfinalized blocks
   * strictly above `canonicalAncestorBlock`. Finalized events (>= finalityDepth) are immune.
   */
  handleChainReorg(
    origin: ChainOrigin,
    canonicalAncestorBlock: number
  ): ChainEventEnvelope[] {
    const rolledBack: ChainEventEnvelope[] = [];
    for (const ev of this.eventsById.values()) {
      const sameChain =
        ev.origin === origin ||
        (origin === "ETHEREUM" && ev.origin === "ISSUER_REGISTRY");
      if (!sameChain || ev.reorgedOut) continue;

      if (ev.blockNumber > canonicalAncestorBlock && !ev.finalized) {
        ev.reorgedOut = true;
        ev.finalized = false;
        ev.confirmations = 0;
        rolledBack.push({ ...ev });
      }
    }
    this.heads[origin] = canonicalAncestorBlock;
    if (origin === "ETHEREUM") {
      this.heads.ISSUER_REGISTRY = canonicalAncestorBlock;
    }
    return rolledBack;
  }

  /**
   * Feedback loop from Figure 1 (`evidence` arrow):
   * On-chain receipt (PAID / REFUNDED) updates monitor's terminal evidence view.
   */
  ingestReceiptFeedback(receipt: OnChainReceipt): void {
    this.receiptsFeedback.set(receipt.tradeId, { ...receipt });
    this.observeEvent({
      eventId: `receipt-${receipt.tradeId}-${receipt.outcome}`,
      origin: "POLYGON_POS",
      eventType: "ON_CHAIN_RECEIPT",
      tradeId: receipt.tradeId,
      authorityEpoch: receipt.authorityEpoch,
      blockNumber: receipt.blockNumber,
      blockHash: receipt.txHash,
      parentBlockHash: "0x" + "0".repeat(64),
      payload: {
        outcome: receipt.outcome,
        receiptId: receipt.receiptId,
        recipient: receipt.recipient,
        usdcAmount: receipt.usdcAmount,
      },
      timestampIso: receipt.emittedAtIso,
    });
  }

  getReceiptFeedback(tradeId: string): OnChainReceipt | null {
    return this.receiptsFeedback.get(tradeId) ?? null;
  }

  /**
   * Simulates dropped cross-chain / issuer relay notifications by removing matching events
   * from the monitor buffer before guard evaluation.
   */
  dropEventsForTrade(
    tradeId: string,
    eventTypes?: ChainEventEnvelope["eventType"][]
  ): number {
    const ids = this.eventIdsByTrade.get(tradeId) ?? [];
    if (ids.length === 0) return 0;
    const typeSet = eventTypes ? new Set(eventTypes) : null;
    const kept: string[] = [];
    let dropped = 0;
    for (const id of ids) {
      const ev = this.eventsById.get(id);
      if (ev && (!typeSet || typeSet.has(ev.eventType))) {
        this.eventsById.delete(id);
        dropped += 1;
      } else {
        kept.push(id);
      }
    }
    this.eventIdsByTrade.set(tradeId, kept);
    return dropped;
  }

  getEventsForTrade(tradeId: string): ChainEventEnvelope[] {
    const out: ChainEventEnvelope[] = [];
    const ids = this.eventIdsByTrade.get(tradeId) ?? [];
    for (const id of ids) {
      const ev = this.eventsById.get(id);
      if (ev) {
        out.push({ ...ev });
      }
    }
    // Sort canonically by blockNumber then authorityEpoch to resist out-of-order network arrival
    out.sort((a, b) => {
      if (a.authorityEpoch !== b.authorityEpoch) {
        return a.authorityEpoch - b.authorityEpoch;
      }
      return a.blockNumber - b.blockNumber;
    });
    return out;
  }
}
