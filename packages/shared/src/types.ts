export type PolicyId =
  | "POLICY_A_ORDER_TIME"
  | "POLICY_B_TRANSFER_RECHECK"
  | "POLICY_C_VERSIONED_EPOCH";

export type SettlementChannelMode = "AUTO" | "GUARD_ONLY" | "PROOF_REQUIRED";

export type IssuerTradeDecision =
  | "COMMIT_AUTHORIZED"
  | "ABORT_FINAL"
  | "HOLD_REVIEW";

export type GuardAction = "PAY_SELLER" | "REFUND_BUYER" | "HOLD_REVIEW";

export type EscrowTerminalOutcome = "PAID" | "REFUNDED";

export type EscrowStatus = "UNFUNDED" | "HELD" | EscrowTerminalOutcome;

export type ChainOrigin = "ETHEREUM" | "POLYGON_POS" | "ISSUER_REGISTRY";

export interface FundTermsConfig {
  fundId: string;
  fundName: string;
  shareSymbol: string;
  shareDecimals: number;
  minimumHoldingShares: string;
  transferRestrictions: {
    requireKycWhitelist: boolean;
    enforceEligibilityPolicy: boolean;
  };
}

export interface ChainRouteConfig {
  name: string;
  chainId: number;
  simulationChainId: number;
  finalityDepthBlocks: number;
  productionFinalityDepthBlocks: number;
  blockTimeSeconds: number;
  escrowAssetSymbol?: string;
  escrowAssetDecimals?: number;
}

export interface SettlementConfig {
  version: string;
  fundTerms: FundTermsConfig;
  routeConfig: {
    assetChain: ChainRouteConfig;
    escrowChain: ChainRouteConfig;
    messaging: {
      allowOutOfOrderDelivery: boolean;
      allowDuplicateDelivery: boolean;
      maxHoldReviewWindowBlocks: number;
      requireIdempotentEscrowReceipt: boolean;
    };
  };
  issuerPolicy: {
    defaultPolicy: PolicyId;
    supportedPolicies: PolicyId[];
    authorityModel: {
      requireTradeIdBinding: boolean;
      requireMonotonicAuthorityEpoch: boolean;
      retroactiveRevocationAfterFinalizedCommitAllowed: boolean;
      unresolvedDefaultsToHold: boolean;
    };
  };
}

export interface TradeOrder {
  tradeId: string;
  buyer: string;
  seller: string;
  shareAmount: string;
  usdcAmount: string;
  policyId: PolicyId;
  orderEpoch: number;
  createdAtBlock: number;
}

export interface ChainEventEnvelope {
  eventId: string;
  origin: ChainOrigin;
  eventType:
    | "ORDER_AUTHORIZED"
    | "BUYER_ELIGIBILITY_REVOKED"
    | "BUYER_ELIGIBILITY_RESTORED"
    | "SELLER_FROZEN"
    | "SELLER_UNFROZEN"
    | "ISSUER_DECISION_RECORDED"
    | "SHARE_TRANSFER_INITIATED"
    | "SHARE_TRANSFER_COMMITTED"
    | "ESCROW_FUNDED"
    | "ON_CHAIN_RECEIPT";
  tradeId: string;
  authorityEpoch: number;
  blockNumber: number;
  blockHash: string;
  parentBlockHash: string;
  confirmations: number;
  finalized: boolean;
  reorgedOut: boolean;
  deliveryCount: number;
  payload: Record<string, unknown>;
  timestampIso: string;
}

export interface VerifiedEvidence {
  evidenceId: string;
  tradeId: string;
  policyId: PolicyId;
  verifiedAtIso: string;
  latestAuthorityEpoch: number;
  orderEpoch: number;
  buyerEligibleAtOrder: boolean;
  buyerCurrentlyEligible: boolean;
  sellerCurrentlyFrozen: boolean;
  issuerDecision: IssuerTradeDecision | null;
  issuerDecisionEpoch: number | null;
  issuerDecisionFinalized: boolean;
  shareTransferCommitted: boolean;
  shareTransferFinalized: boolean;
  shareCommitEpoch: number | null;
  shareTransferBlockNumber: number | null;
  escrowFunded: boolean;
  escrowFundingFinalized: boolean;
  escrowTerminalReceipt: EscrowTerminalOutcome | null;
  hasUnfinalizedActivity: boolean;
  hasReorgedEvents: boolean;
  rejectedReasons: string[];
  acceptedEventIds: string[];
  cryptographicProof?: CryptographicProofBundle;
}

export interface Eip712DomainInfo {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export interface CryptographicProofBundle {
  issuerDecision?: IssuerTradeDecision;
  issuerDecisionSig?: string;
  issuerDecisionEpoch?: number;
  commitAuthorizedSig?: string;
  commitAuthorizedEpoch?: number;
  abortFinalSig?: string;
  abortFinalEpoch?: number;
  issuerSigner?: string;
  commitAttestationSig?: string;
  commitEpoch?: number;
  commitBlock?: number;
  commitBlockHash?: string;
  nonCommitAttestationSig?: string;
  checkedBlock?: number;
  checkedBlockHash?: string;
  checkpointWitness?: string;
  eip712Domain?: Eip712DomainInfo;
}

export interface HoldReviewOnChainState {
  active: boolean;
  recorder: string;
  recordedBlock: number;
  holdCount: number;
  holdEpoch: number;
  ruleIdHash: string;
  evidenceHash: string;
}

export interface GasMetricsEntry {
  chain: "ETHEREUM" | "POLYGON_POS";
  operation: string;
  policyId: PolicyId | "N/A";
  tradeId: string;
  gasUsed: number;
}

export interface GuardDecision {
  decisionId: string;
  tradeId: string;
  policyId: PolicyId;
  action: GuardAction;
  ruleId: string;
  reason: string;
  authorityEpoch: number;
  evidenceHash: string;
  decidedAtIso: string;
}

export interface OnChainReceipt {
  receiptId: string;
  tradeId: string;
  outcome: EscrowTerminalOutcome;
  recipient: string;
  usdcAmount: string;
  authorityEpoch: number;
  evidenceHash: string;
  txHash: string;
  blockNumber: number;
  finalized: boolean;
  emittedAtIso: string;
}

export interface DecisionRuleEntry {
  ruleId: string;
  action: GuardAction;
  label: string;
  description: string;
  requiredSafetyProperties: string[];
  appliesToPolicies: PolicyId[];
}

export interface AcceptedDecisionRulesArtifact {
  version: string;
  generatedAtIso: string;
  recommendedPolicy: PolicyId;
  sourceConfigVersion: string;
  finalityRequirements: {
    ethereumFinalityDepthBlocks: number;
    polygonPosFinalityDepthBlocks: number;
    requireFinalizedCommitForPay: boolean;
    requireFinalizedAbortAndNoShareCommitForRefund: boolean;
  };
  livenessConditions: {
    requireBoundedChainFinality: boolean;
    requireEventualMessageDelivery: boolean;
    requireBoundedIssuerResolution: boolean;
    maxHoldReviewWindowBlocks: number;
  };
  tlcVerificationSummary: {
    policyA: { safetyPassed: boolean; violatedProperties: string[]; summary: string };
    policyB: { safetyPassed: boolean; violatedProperties: string[]; summary: string };
    policyC: {
      safetyPassed: boolean;
      conditionalLivenessPassed: boolean;
      verifiedProperties: string[];
      summary: string;
    };
  };
  rules: DecisionRuleEntry[];
}

export interface AuditEvidenceRecord {
  seq: number;
  recordId: string;
  category:
    | "ACCEPTED_DECISION_RULES"
    | "VERIFIED_EVIDENCE"
    | "HOLD_REVIEW"
    | "ON_CHAIN_RECEIPT"
    | "REORG_ROLLBACK"
    | "VERIFICATION_REJECTION";
  tradeId: string;
  authorityEpoch: number;
  timestampIso: string;
  payload: unknown;
  prevHash: string;
  hash: string;
}
