import {
  loadAcceptedDecisionRules,
  loadSettlementConfig,
  resolveWorkspaceRoot,
  type AcceptedDecisionRulesArtifact,
  type GuardDecision,
  type OnChainReceipt,
  type PolicyId,
  type SettlementChannelMode,
  type SettlementConfig,
  type TradeOrder,
  type VerifiedEvidence,
} from "@rwa/shared";
import { AuditEvidenceStore } from "../audit/AuditEvidenceStore.js";
import {
  DualChainBridge,
  type DualChainSnapshotState,
} from "../chain/DualChainBridge.js";
import { EscrowExecutor } from "../executor/EscrowExecutor.js";
import { SettlementGuard } from "../guard/SettlementGuard.js";
import {
  FinalityEventMonitor,
  type MonitorChainHeads,
} from "../monitor/FinalityEventMonitor.js";
import { EvidenceVerifier } from "../verifier/EvidenceVerifier.js";

export interface SettlementStepResult {
  evidence: VerifiedEvidence;
  decision: GuardDecision;
  executed: boolean;
  held: boolean;
  holdRecordedOnChain: boolean;
  receipt: OnChainReceipt | null;
  chainState: DualChainSnapshotState;
}

export class SettlementCoordinator {
  public readonly config: SettlementConfig;
  public readonly acceptedRules: AcceptedDecisionRulesArtifact;
  public readonly auditStore: AuditEvidenceStore;
  public readonly monitor: FinalityEventMonitor;
  public readonly verifier: EvidenceVerifier;
  public readonly guard: SettlementGuard;
  public readonly bridge: DualChainBridge;
  public readonly executor: EscrowExecutor;
  public readonly autoEscalateOnTimeout: boolean;
  private readonly orders = new Map<string, TradeOrder>();

  private constructor(
    config: SettlementConfig,
    acceptedRules: AcceptedDecisionRulesArtifact,
    auditStore: AuditEvidenceStore,
    monitor: FinalityEventMonitor,
    verifier: EvidenceVerifier,
    guard: SettlementGuard,
    bridge: DualChainBridge,
    executor: EscrowExecutor,
    autoEscalateOnTimeout: boolean
  ) {
    this.config = config;
    this.acceptedRules = acceptedRules;
    this.auditStore = auditStore;
    this.monitor = monitor;
    this.verifier = verifier;
    this.guard = guard;
    this.bridge = bridge;
    this.executor = executor;
    this.autoEscalateOnTimeout = autoEscalateOnTimeout;
  }

  static async create(options?: {
    workspaceRoot?: string;
    auditPersistPath?: string;
    settlementChannelMode?: SettlementChannelMode;
    autoEscalateOnTimeout?: boolean;
  }): Promise<SettlementCoordinator> {
    const root = options?.workspaceRoot ?? resolveWorkspaceRoot();
    const config = loadSettlementConfig(root);
    const acceptedRules = loadAcceptedDecisionRules(root);
    const auditStore = new AuditEvidenceStore(options?.auditPersistPath);
    auditStore.recordAcceptedRules(acceptedRules);

    const monitor = new FinalityEventMonitor(acceptedRules);
    const verifier = new EvidenceVerifier(monitor, auditStore);
    const guard = new SettlementGuard(acceptedRules, auditStore);
    const bridge = await DualChainBridge.create(
      config,
      monitor,
      auditStore,
      root
    );
    if (options?.settlementChannelMode) {
      bridge.setSettlementChannelMode(options.settlementChannelMode);
    }
    verifier.setTrustedSigners({
      issuerAddress: bridge.issuerAddress,
      checkpointWitnessAddress: bridge.checkpointWitnessAddress,
    });
    const executor = new EscrowExecutor(bridge, monitor, auditStore);

    return new SettlementCoordinator(
      config,
      acceptedRules,
      auditStore,
      monitor,
      verifier,
      guard,
      bridge,
      executor,
      options?.autoEscalateOnTimeout ?? true
    );
  }

  async authorizeOrderOnly(params: {
    tradeId: string;
    policyId?: PolicyId;
    shareAmount: string;
    usdcAmount: string;
    buyerAddress?: string;
    expiryDelayBlocks?: number;
  }): Promise<TradeOrder> {
    const policyId = params.policyId ?? this.config.issuerPolicy.defaultPolicy;
    const preEpoch = (await this.bridge.getChainSnapshot(params.tradeId))
      .registryEpoch;

    const order: TradeOrder = {
      tradeId: params.tradeId,
      buyer: params.buyerAddress ?? this.bridge.buyerAddress,
      seller: this.bridge.sellerAddress,
      shareAmount: params.shareAmount,
      usdcAmount: params.usdcAmount,
      policyId,
      orderEpoch: preEpoch,
      createdAtBlock: this.monitor.getChainHeads().ETHEREUM + 1,
    };

    const auth = await this.bridge.authorizeOrder(
      order,
      params.expiryDelayBlocks ? { expiryDelayBlocks: params.expiryDelayBlocks } : undefined
    );
    order.orderEpoch = auth.orderEpoch;
    order.createdAtBlock = auth.blockNumber;
    this.orders.set(order.tradeId, order);
    return order;
  }

  async placeAndFundOrder(params: {
    tradeId: string;
    policyId?: PolicyId;
    shareAmount: string;
    usdcAmount: string;
    expiryDelayBlocks?: number;
  }): Promise<TradeOrder> {
    const order = await this.authorizeOrderOnly(params);
    await this.bridge.fundEscrow(order);
    return order;
  }

  async placeAndFundOrderForBuyer(params: {
    tradeId: string;
    policyId?: PolicyId;
    shareAmount: string;
    usdcAmount: string;
    buyerAddress: string;
    buyerSigner: import("ethers").Signer;
    expiryDelayBlocks?: number;
  }): Promise<TradeOrder> {
    const order = await this.authorizeOrderOnly({
      tradeId: params.tradeId,
      policyId: params.policyId,
      shareAmount: params.shareAmount,
      usdcAmount: params.usdcAmount,
      buyerAddress: params.buyerAddress,
      expiryDelayBlocks: params.expiryDelayBlocks,
    });
    await this.bridge.fundEscrowAsBuyer(order, params.buyerSigner);
    return order;
  }

  getOrder(tradeId: string): TradeOrder {
    const order = this.orders.get(tradeId);
    if (!order) {
      throw new Error(`Unknown tradeId in coordinator: ${tradeId}`);
    }
    return order;
  }

  /**
   * Automatically escalates and recovers an unresolved `HELD` position once Polygon PoS
   * block height reaches `fundedBlock + holdTimeoutBlocks`.
   */
  async tryAutoEscalateTimedOutHold(
    tradeId: string,
    mode: "PERMISSIONLESS_MPT" | "CUSTODIAN_WITNESS" = "PERMISSIONLESS_MPT"
  ): Promise<SettlementStepResult | null> {
    const order = this.getOrder(tradeId);
    const timeoutState = await this.bridge.getHoldTimeoutStatus(tradeId);
    if (!timeoutState.timedOut) {
      return null;
    }

    const recovery =
      mode === "PERMISSIONLESS_MPT"
        ? await this.bridge.escalateAndRecoverHoldPermissionlessMpt(tradeId)
        : await this.bridge.escalateAndRecoverHold(tradeId);
    const evidence = this.verifier.verifyForTrade(order);
    const postDecision = this.guard.evaluate(evidence);
    const chainState = await this.bridge.getChainSnapshot(tradeId);

    return {
      evidence,
      decision: postDecision,
      executed: true,
      held: false,
      holdRecordedOnChain: false,
      receipt: recovery.receipt,
      chainState,
    };
  }

  /**
   * Sweeps all orders tracked by the runtime coordinator and recovers any timed-out `HELD` escrows.
   */
  async sweepTimedOutHolds(
    mode: "PERMISSIONLESS_MPT" | "CUSTODIAN_WITNESS" = "PERMISSIONLESS_MPT"
  ): Promise<SettlementStepResult[]> {
    const resolved: SettlementStepResult[] = [];
    for (const tradeId of this.orders.keys()) {
      const res = await this.tryAutoEscalateTimedOutHold(tradeId, mode);
      if (res) {
        resolved.push(res);
      }
    }
    return resolved;
  }

  async evaluateAndExecute(tradeId: string): Promise<SettlementStepResult> {
    const order = this.getOrder(tradeId);
    const evidence = this.verifier.verifyForTrade(order);
    const decision = this.guard.evaluate(evidence);
    const exec = await this.executor.execute(
      decision,
      evidence.cryptographicProof
    );
    if (
      !exec.executed &&
      decision.action === "HOLD_REVIEW" &&
      decision.ruleId !== "R-HOLD-ALREADY-TERMINAL" &&
      this.autoEscalateOnTimeout
    ) {
      const recovered = await this.tryAutoEscalateTimedOutHold(
        tradeId,
        "PERMISSIONLESS_MPT"
      );
      if (recovered) {
        return recovered;
      }
    }
    const chainState = await this.bridge.getChainSnapshot(tradeId);

    return {
      evidence,
      decision,
      executed: exec.executed,
      held: exec.held,
      holdRecordedOnChain: exec.holdRecordedOnChain,
      receipt: exec.receipt,
      chainState,
    };
  }

  /**
   * Simulates duplicate and out-of-order network delivery of all previously seen events for tradeId.
   */
  replayDuplicateAndOutOfOrderEvents(tradeId: string): number {
    const events = this.monitor.getEventsForTrade(tradeId);
    const reversed = [...events].reverse();
    let duplicates = 0;
    for (const ev of reversed) {
      const res = this.monitor.observeEvent({
        eventId: ev.eventId,
        origin: ev.origin,
        eventType: ev.eventType,
        tradeId: ev.tradeId,
        authorityEpoch: ev.authorityEpoch,
        blockNumber: ev.blockNumber,
        blockHash: ev.blockHash,
        parentBlockHash: ev.parentBlockHash,
        payload: ev.payload,
        timestampIso: ev.timestampIso,
      });
      if (res.isDuplicate) duplicates += 1;
    }
    return duplicates;
  }

  getChainHeads(): MonitorChainHeads {
    return this.monitor.getChainHeads();
  }
}
