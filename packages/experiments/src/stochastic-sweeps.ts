import type { ExtendedProtocolId } from "./htlc-baseline.js";
import type { TestnetCalibrationArtifact } from "./testnet-telemetry.js";
import { meanCi95, wilsonCi95 } from "./stats-ci.js";

export interface StochasticConfig {
  trialsPerPolicy: number;
  seed: number;
  revocationProbability: number;
  duplicateProbability: number;
  reorderProbability: number;
  reorgProbability: number;
  polReorgProbability?: number;
  meanReorgDepth: number;
  ethereumFinalityDepth: number;
  polygonFinalityDepth: number;
  maxHoldWindowBlocks: number;
  silentIssuerProbability: number;
  meanIssuerDelayBlocks?: number;
  messageDropProbability?: number;
  relayerCrashProbability?: number;
  enforceRq5Bounds?: boolean;
  ethBlockTimeMeanSec?: number;
  ethBlockTimeStdSec?: number;
  polBlockTimeMeanSec?: number;
  polBlockTimeStdSec?: number;
  rpcOverheadSec?: number;
  calibrationLabel?: string;
}

export interface CalibratedRegimeResult {
  regimeId: string;
  regimeLabel: string;
  ethereumFinalityDepth: number;
  polygonFinalityDepth: number;
  ethBlockTimeSec: number;
  polBlockTimeSec: number;
  summaries: MonteCarloPolicySummary[];
}

export type RevocationTimingPhase =
  | "NONE"
  | "PRE_COMMIT"
  | "UNFINALIZED"
  | "POST_FINALITY";

export type Rq4FaultClass =
  | "CLEAN_IN_ORDER"
  | "DELAYED_REORDERED"
  | "DUPLICATE_REPLAY"
  | "ETH_REORG"
  | "POLYGON_REORG";

export interface MonteCarloFaultSummary {
  protocol: ExtendedProtocolId;
  faultClass: Rq4FaultClass;
  trials: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1ViolationRate: number;
  s2ViolationRate: number;
  s3ViolationRate: number;
  s4ViolationRate: number;
  s5ViolationRate: number;
  livenessCompletionRate: number;
}

export interface MonteCarloPhaseSummary {
  protocol: ExtendedProtocolId;
  phase: RevocationTimingPhase;
  trials: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1ViolationRate: number;
  s2ViolationRate: number;
  s3ViolationRate: number;
  s4ViolationRate: number;
  s5ViolationRate: number;
  livenessCompletionRate: number;
  meanSettlementSeconds: number;
  meanLatencyCi95HalfWidth: number;
  p95SettlementSeconds: number;
}

export interface MonteCarloPolicySummary {
  protocol: ExtendedProtocolId;
  trials: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1ViolationRate: number;
  s2ViolationRate: number;
  s2ViolationCount: number;
  s3ViolationRate: number;
  s4ViolationRate: number;
  s5ViolationRate: number;
  livenessCompletionRate: number;
  livenessCi95Low: number;
  livenessCi95High: number;
  meanSettlementSeconds: number;
  meanLatencyCi95HalfWidth: number;
  latencyStdDevSec: number;
  p95SettlementSeconds: number;
}

export interface ParetoDepthPoint {
  ethereumFinalityDepth: number;
  protocol: "POLICY_B_TRANSFER_RECHECK" | "POLICY_C_VERSIONED_EPOCH";
  trials: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  reorgViolationRate: number;
  meanSettlementSeconds: number;
  meanLatencyCi95HalfWidth: number;
  p95SettlementSeconds: number;
}

export interface LivenessSweepPoint {
  protocol: ExtendedProtocolId;
  silentIssuerProbability: number;
  meanIssuerDelayBlocks: number;
  trials: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  livenessCompletionRate: number;
  livenessCi95Low: number;
  livenessCi95High: number;
  postEscalationNativeSafetyRate: number;
  postEscalationNativeSafetyCi95Low: number;
  postEscalationNativeSafetyCi95High: number;
  postEscalationNativeLivenessRate: number;
  postEscalationNativeLivenessCi95Low: number;
  postEscalationNativeLivenessCi95High: number;
  postEscalationMptLivenessRate: number;
  postEscalationMptLivenessCi95Low: number;
  postEscalationMptLivenessCi95High: number;
  safeHoldRate: number;
  meanHoldDurationSeconds: number;
  meanDurationCi95HalfWidth: number;
}

export type Rq5BoundAxis =
  | "TIMEOUT_VS_FINALITY"
  | "MESSAGE_DROP"
  | "RELAYER_CRASH";

export interface Rq5BoundSweepPoint {
  axis: Rq5BoundAxis;
  protocol: ExtendedProtocolId;
  paramName: "holdTimeoutBlocks" | "messageDropProbability" | "relayerCrashProbability";
  paramValue: number;
  finalitySumBlocks: number;
  prematureTimeoutRegion: boolean;
  trials: number;
  preEscalationSafetyRate: number;
  preEscalationLivenessRate: number;
  postEscalationNativeSafetyRate: number;
  postEscalationNativeSafetyCi95Low: number;
  postEscalationNativeSafetyCi95High: number;
  postEscalationNativeLivenessRate: number;
  postEscalationNativeLivenessCi95Low: number;
  postEscalationNativeLivenessCi95High: number;
  postEscalationMptLivenessRate: number;
  postEscalationMptLivenessCi95Low: number;
  postEscalationMptLivenessCi95High: number;
  withinHoldWindowRate: number;
  prematureDeferredRate: number;
  s1ViolationRate: number;
  s2ViolationRate: number;
  s3ViolationRate: number;
  s4ViolationRate: number;
  meanDurationSeconds: number;
  meanDurationCi95HalfWidth: number;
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

function sampleGeometricDepth(rng: () => number, meanDepth: number): number {
  const p = Math.min(0.95, Math.max(0.15, 1 / meanDepth));
  let depth = 1;
  while (rng() > p && depth < 12) {
    depth += 1;
  }
  return depth;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[idx];
}

function sampleNormalPositive(rng: () => number, mean: number, std: number, minVal: number): number {
  if (std <= 0) return Math.max(minVal, mean);
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  return Math.max(minVal, mean + z * std);
}

function sampleIssuerResolveBlocks(
  rng: () => number,
  meanDelayBlocks: number,
  silentIssuer: boolean,
  maxHoldWindowBlocks: number
): number {
  if (silentIssuer) return maxHoldWindowBlocks + 50;
  const mean = Math.max(1, meanDelayBlocks);
  if (mean <= 1) return 1;
  const p = Math.min(0.99, Math.max(0.02, 1 / mean));
  const u = Math.max(1e-9, 1 - rng());
  return 1 + Math.floor(Math.log(u) / Math.log(1 - p));
}

function simulateSingleTrial(
  protocol: ExtendedProtocolId,
  cfg: StochasticConfig,
  rng: () => number,
  polAuxRng?: () => number,
  rq5AuxRng?: () => number
): {
  revPhase: RevocationTimingPhase;
  hasEthReorg: boolean;
  hasPolReorg: boolean;
  msgDelayedOrReordered: boolean;
  msgDuplicated: boolean;
  s1: boolean;
  s2: boolean;
  s3: boolean;
  s4: boolean;
  s5: boolean;
  settled: boolean;
  latencySec: number;
  postNativeS1: boolean;
  postNativeS2: boolean;
  postNativeS3: boolean;
  postNativeS4: boolean;
  postNativeS5: boolean;
  postNativeSettled: boolean;
  postMptSettled: boolean;
  prematureDeferred: boolean;
  withinHoldWindow: boolean;
} {
  const ethBlockSec = sampleNormalPositive(
    rng,
    cfg.ethBlockTimeMeanSec ?? 12,
    cfg.ethBlockTimeStdSec ?? 0,
    2
  );
  const polBlockSec = sampleNormalPositive(
    rng,
    cfg.polBlockTimeMeanSec ?? 2,
    cfg.polBlockTimeStdSec ?? 0,
    0.5
  );
  const rpcOverheadSec = cfg.rpcOverheadSec ?? 0;

  const hasRevocation = rng() < cfg.revocationProbability;
  // Timing phase of revocation: pre-commit (0.45), unfinalized window (0.25), post-finality (0.30)
  const revRoll = rng();
  const revPhase: RevocationTimingPhase = !hasRevocation
    ? "NONE"
    : revRoll < 0.45
    ? "PRE_COMMIT"
    : revRoll < 0.70
    ? "UNFINALIZED"
    : "POST_FINALITY";

  const hasReorg = rng() < cfg.reorgProbability;
  const reorgDepth = hasReorg ? sampleGeometricDepth(rng, cfg.meanReorgDepth) : 0;
  const msgDelayedOrReordered = rng() < cfg.reorderProbability;
  const msgDuplicated = rng() < cfg.duplicateProbability;
  const silentIssuer = rng() < cfg.silentIssuerProbability;

  // Auxiliary Polygon PoS reorg draw only when polReorgProbability > 0 (preserves E2/E6 seeds verbatim)
  const polProb = cfg.polReorgProbability ?? 0;
  const hasPolReorg = polProb > 0 && (polAuxRng ? polAuxRng() : rng()) < polProb;
  const polReorgFailRoll = hasPolReorg && polAuxRng ? polAuxRng() : 1.0;

  // Auxiliary RQ5 messaging & guard-crash draws only when configured
  const auxDraw = rq5AuxRng ?? polAuxRng ?? rng;
  const msgDropProb = cfg.messageDropProbability ?? 0;
  const relayerCrashProb = cfg.relayerCrashProbability ?? 0;
  const msgDropped = msgDropProb > 0 && auxDraw() < msgDropProb;
  const relayerCrashed = relayerCrashProb > 0 && auxDraw() < relayerCrashProb;
  const rq5Mode = Boolean(
    cfg.enforceRq5Bounds ||
      cfg.meanIssuerDelayBlocks !== undefined ||
      msgDropProb > 0 ||
      relayerCrashProb > 0
  );

  // Base chain timing (blocks on Ethereum & Polygon PoS + empirical RPC overhead)
  const polExtraLatencySec = hasPolReorg ? (1 + Math.min(3, cfg.polygonFinalityDepth)) * polBlockSec : 0;
  const escrowFundLatencySec = cfg.polygonFinalityDepth * polBlockSec + polExtraLatencySec + rpcOverheadSec;
  const networkDeliverySec =
    (msgDelayedOrReordered ? 8 + rng() * 35 : 2 + rng() * 6) + rpcOverheadSec;
  const issuerResolveBlocks =
    cfg.meanIssuerDelayBlocks !== undefined
      ? sampleIssuerResolveBlocks(
          rng,
          cfg.meanIssuerDelayBlocks,
          silentIssuer,
          cfg.maxHoldWindowBlocks
        )
      : silentIssuer
      ? cfg.maxHoldWindowBlocks + 50
      : 1 + Math.floor(rng() * Math.min(8, cfg.maxHoldWindowBlocks));

  const rq5WaitTimeoutSec =
    Math.max(cfg.maxHoldWindowBlocks, cfg.ethereumFinalityDepth + cfg.polygonFinalityDepth) *
    ethBlockSec;
  const finalityThresholdBlocks =
    cfg.ethereumFinalityDepth +
    cfg.polygonFinalityDepth +
    (hasReorg && reorgDepth < cfg.ethereumFinalityDepth ? reorgDepth : 0);
  const prematureTimeoutWindow = cfg.maxHoldWindowBlocks <= finalityThresholdBlocks;
  const uncoordinatedTimeoutCollision =
    rq5Mode &&
    prematureTimeoutWindow &&
    revPhase !== "PRE_COMMIT" &&
    !silentIssuer &&
    (finalityThresholdBlocks >= cfg.maxHoldWindowBlocks ||
      issuerResolveBlocks + cfg.polygonFinalityDepth > cfg.maxHoldWindowBlocks);
  const exceededHoldDelay = silentIssuer || issuerResolveBlocks > cfg.maxHoldWindowBlocks;

  const makeOut = (
    s1: boolean,
    s2: boolean,
    s3: boolean,
    s4: boolean,
    s5: boolean,
    settled: boolean,
    latencySec: number,
    postOverrides?: {
      postNativeS1?: boolean;
      postNativeS2?: boolean;
      postNativeS3?: boolean;
      postNativeS4?: boolean;
      postNativeS5?: boolean;
      postNativeSettled?: boolean;
      postMptSettled?: boolean;
      prematureDeferred?: boolean;
      withinHoldWindow?: boolean;
    }
  ) => ({
    revPhase,
    hasEthReorg: hasReorg && reorgDepth >= 1,
    hasPolReorg,
    msgDelayedOrReordered,
    msgDuplicated,
    s1,
    s2,
    s3,
    s4,
    s5,
    settled,
    latencySec,
    postNativeS1: postOverrides?.postNativeS1 ?? s1,
    postNativeS2: postOverrides?.postNativeS2 ?? s2,
    postNativeS3: postOverrides?.postNativeS3 ?? s3,
    postNativeS4: postOverrides?.postNativeS4 ?? s4,
    postNativeS5: postOverrides?.postNativeS5 ?? s5,
    postNativeSettled: postOverrides?.postNativeSettled ?? settled,
    postMptSettled: postOverrides?.postMptSettled ?? settled,
    prematureDeferred: postOverrides?.prematureDeferred ?? false,
    withinHoldWindow: postOverrides?.withinHoldWindow ?? true,
  });

  let shareOwner: "SELLER" | "BUYER" = "SELLER";
  let escrowState: "HELD" | "PAID" | "REFUNDED" = "HELD";
  let preCommitRevoked = false;
  let commitFinalized = false;

  if (protocol === "POLICY_A_ORDER_TIME") {
    // Policy A: relies on order snapshot; acts eagerly on unfinalized commits!
    // In RQ5 mode: if centralized guard crashes, relay message drops, or L1 clearance stalls, single-guard deadlocks HELD.
    if (rq5Mode && (relayerCrashed || msgDropped || exceededHoldDelay)) {
      return makeOut(true, true, true, true, true, false, rq5WaitTimeoutSec, {
        postNativeS3: !uncoordinatedTimeoutCollision,
        postNativeSettled: uncoordinatedTimeoutCollision,
        postMptSettled: true,
        prematureDeferred: prematureTimeoutWindow,
        withinHoldWindow: !prematureTimeoutWindow,
      });
    }
    if (revPhase === "PRE_COMMIT") preCommitRevoked = true;
    const reorgWipedCommit = hasReorg && reorgDepth >= 1;
    shareOwner = reorgWipedCommit ? "SELLER" : "BUYER";
    commitFinalized = !reorgWipedCommit;
    // Policy A executes PAID as soon as commit message arrives (even if reorged or revoked mid-flight)
    escrowState = "PAID";
    const s2 = commitFinalized && shareOwner === "BUYER";
    const s4 = !preCommitRevoked;
    return makeOut(
      true,
      s2,
      true,
      s4,
      !msgDuplicated || escrowState === "PAID",
      true,
      escrowFundLatencySec + ethBlockSec + networkDeliverySec,
      {
        postNativeS3: !uncoordinatedTimeoutCollision,
        prematureDeferred: prematureTimeoutWindow,
        withinHoldWindow: !prematureTimeoutWindow,
      }
    );
  }

  if (protocol === "POLICY_B_TRANSFER_RECHECK") {
    // Policy B: re-checks live eligibility without versioned epoch or finality gate.
    // Under guard crash, dropped messages, or issuer stalls, native single-guard Policy B locks HELD unless MPT timeout runs.
    if (rq5Mode && (relayerCrashed || msgDropped || exceededHoldDelay)) {
      return makeOut(true, true, true, true, true, false, rq5WaitTimeoutSec, {
        postNativeS3: !uncoordinatedTimeoutCollision,
        postNativeSettled: uncoordinatedTimeoutCollision,
        postMptSettled: true,
        prematureDeferred: prematureTimeoutWindow,
        withinHoldWindow: !prematureTimeoutWindow,
      });
    }

    if (revPhase === "PRE_COMMIT") {
      preCommitRevoked = true;
      escrowState = "REFUNDED";
      return makeOut(
        true,
        true,
        true,
        true,
        true,
        true,
        escrowFundLatencySec + issuerResolveBlocks * ethBlockSec + networkDeliverySec,
        { withinHoldWindow: issuerResolveBlocks <= cfg.maxHoldWindowBlocks && !prematureTimeoutWindow }
      );
    }

    // Commit happens on Ethereum
    const reorgWipedCommit = hasReorg && reorgDepth >= 1;
    if (reorgWipedCommit && !msgDelayedOrReordered) {
      // Eager unfinalized observer without finality gate pays seller despite reorg!
      escrowState = "PAID";
      return makeOut(
        true,
        false,
        true,
        true,
        false,
        true,
        escrowFundLatencySec + ethBlockSec + networkDeliverySec
      );
    }

    shareOwner = reorgWipedCommit ? "SELLER" : "BUYER";
    commitFinalized = !reorgWipedCommit;

    // Post-commit or unfinalized revocation OR reordered revocation causes live re-check at Polygon to REFUND!
    // Single-escrow mutual exclusion holds on-chain (S1 = true); violation is S3 split-brain refund after L1 transfer.
    if (revPhase === "UNFINALIZED" || revPhase === "POST_FINALITY") {
      escrowState = "REFUNDED";
      const s3 = shareOwner !== "BUYER"; // Split brain!
      return makeOut(
        true,
        true,
        s3,
        true,
        true,
        true,
        escrowFundLatencySec + ethBlockSec + networkDeliverySec
      );
    }

    escrowState = "PAID";
    return makeOut(
      true,
      commitFinalized && shareOwner === "BUYER",
      true,
      true,
      true,
      true,
      escrowFundLatencySec + ethBlockSec + networkDeliverySec,
      {
        postNativeS3: !uncoordinatedTimeoutCollision,
        prematureDeferred: prematureTimeoutWindow,
        withinHoldWindow: !prematureTimeoutWindow,
      }
    );
  }

  if (protocol === "HTLC_ATOMIC_SWAP") {
    // Baseline HTLC: hashlock secret revealed on Polygon vs Ethereum compliance + timelock expiry
    if (revPhase === "PRE_COMMIT") {
      if (rq5Mode && (relayerCrashed || msgDropped || exceededHoldDelay)) {
        // Pre-timeout stalled waiting on timelock; after timelock buyer refunds cleanly if secret wasn't claimed
        return makeOut(true, true, true, true, true, false, cfg.maxHoldWindowBlocks * ethBlockSec, {
          postNativeS2: !relayerCrashed && msgDropped ? false : true,
          postNativeSettled: true,
          postMptSettled: true,
        });
      }
      // Seller reveals secret to claim USDC on Polygon, Ethereum compliance blocks buyer share transfer -> broken atomicity
      escrowState = "PAID";
      shareOwner = "SELLER";
      return makeOut(
        true,
        false,
        true,
        true,
        true,
        true,
        escrowFundLatencySec + ethBlockSec * 2 + networkDeliverySec
      );
    }
    const timelockSplitBrain =
      rq5Mode &&
      (prematureTimeoutWindow || msgDropped || relayerCrashed || exceededHoldDelay);
    if ((msgDelayedOrReordered && rng() < 0.45) || (hasPolReorg && polReorgFailRoll < 0.35)) {
      // Timelock expires or Polygon HTLC preimage-claim reorgs after share claim -> split-brain refund
      shareOwner = "BUYER";
      escrowState = "REFUNDED";
      return makeOut(
        false,
        true,
        false,
        true,
        true,
        true,
        cfg.maxHoldWindowBlocks * ethBlockSec
      );
    }
    if (timelockSplitBrain) {
      // Pre-timelock wait stalls; once timelock expires before remote delivery/finality, coupled S1/S3 split-brain occurs
      return makeOut(
        true,
        true,
        true,
        true,
        true,
        false,
        cfg.maxHoldWindowBlocks * ethBlockSec,
        {
          postNativeS1: false,
          postNativeS3: false,
          postNativeSettled: true,
          postMptSettled: true,
        }
      );
    }
    shareOwner = "BUYER";
    escrowState = "PAID";
    return makeOut(
      true,
      true,
      true,
      true,
      true,
      true,
      escrowFundLatencySec + ethBlockSec * 2 + networkDeliverySec
    );
  }

  // POLICY_C_VERSIONED_EPOCH (Proposed Finality-Aware + Versioned Epoch + Permissionless Timeout Architecture)
  const deferredForFinality = rq5Mode && prematureTimeoutWindow;
  const baseCommitLatency =
    escrowFundLatencySec +
    (issuerResolveBlocks + cfg.ethereumFinalityDepth) * ethBlockSec +
    networkDeliverySec;
  const blockedPreEscalation = rq5Mode && (exceededHoldDelay || msgDropped || deferredForFinality);

  if (revPhase === "PRE_COMMIT") {
    preCommitRevoked = true;
    if (blockedPreEscalation) {
      // Pre-escalation holds safely (HOLD_REVIEW); post-escalation recovers REFUNDED permissionlessly once finalized!
      const resolvedLatency = deferredForFinality ? rq5WaitTimeoutSec : baseCommitLatency;
      return makeOut(true, true, true, true, true, false, cfg.maxHoldWindowBlocks * ethBlockSec, {
        postNativeSettled: true,
        postMptSettled: true,
        prematureDeferred: deferredForFinality,
        withinHoldWindow: !deferredForFinality && !exceededHoldDelay,
      });
    }
    escrowState = "REFUNDED";
    return makeOut(
      true,
      true,
      true,
      true,
      true,
      true,
      baseCommitLatency
    );
  }

  // Reorg happens before finality depth: Policy C waits k_ETH blocks!
  const deepReorgBeyondFinality = hasReorg && reorgDepth >= cfg.ethereumFinalityDepth;
  if (hasReorg && !deepReorgBeyondFinality) {
    // Monitor dropped unfinalized commit cleanly before finality depth!
    if (revPhase === "UNFINALIZED") {
      if (blockedPreEscalation) {
        return makeOut(true, true, true, true, true, false, cfg.maxHoldWindowBlocks * ethBlockSec, {
          postNativeSettled: true,
          postMptSettled: true,
          prematureDeferred: deferredForFinality,
          withinHoldWindow: !deferredForFinality && !exceededHoldDelay,
        });
      }
      escrowState = "REFUNDED";
      return makeOut(
        true,
        true,
        true,
        true,
        true,
        true,
        escrowFundLatencySec +
          (reorgDepth + issuerResolveBlocks + cfg.ethereumFinalityDepth) * ethBlockSec +
          networkDeliverySec
      );
    }
    if (rq5Mode && (msgDropped || deferredForFinality)) {
      // Pre-escalation holds safely if commit msg dropped or finality > T_hold; permissionless MPT recovers post-timeout!
      return makeOut(true, true, true, true, true, false, cfg.maxHoldWindowBlocks * ethBlockSec, {
        postNativeSettled: true,
        postMptSettled: true,
        prematureDeferred: deferredForFinality,
        withinHoldWindow: !deferredForFinality,
      });
    }
    // Re-submitted and finalized cleanly on canonical fork (even if single Guard crashed!)
    shareOwner = "BUYER";
    commitFinalized = true;
    escrowState = "PAID";
    return makeOut(
      true,
      true,
      true,
      true,
      true,
      true,
      escrowFundLatencySec +
        (reorgDepth + cfg.ethereumFinalityDepth + 1) * ethBlockSec +
        networkDeliverySec
    );
  }

  if (deepReorgBeyondFinality) {
    // Reorg deeper than configured finalityDepth k_ETH (used in E2 Pareto sweep!)
    shareOwner = "SELLER";
    commitFinalized = false;
    escrowState = "PAID";
    return makeOut(
      true,
      false,
      true,
      true,
      false,
      true,
      escrowFundLatencySec + cfg.ethereumFinalityDepth * ethBlockSec + networkDeliverySec
    );
  }

  if (rq5Mode && (msgDropped || deferredForFinality || issuerResolveBlocks > cfg.maxHoldWindowBlocks)) {
    return makeOut(true, true, true, true, true, false, cfg.maxHoldWindowBlocks * ethBlockSec, {
      postNativeSettled: true,
      postMptSettled: true,
      prematureDeferred: deferredForFinality,
      withinHoldWindow: !deferredForFinality && issuerResolveBlocks <= cfg.maxHoldWindowBlocks,
    });
  }

  // Canonical commit survived finality (even if POST_FINALITY or UNFINALIZED prospective revocation occurred)
  shareOwner = "BUYER";
  commitFinalized = true;
  escrowState = "PAID";
  return makeOut(
    true,
    true,
    true,
    true,
    true,
    true,
    escrowFundLatencySec + cfg.ethereumFinalityDepth * ethBlockSec + networkDeliverySec
  );
}

export function runMonteCarloFaultInjection(
  overrides: Partial<StochasticConfig> = {}
): {
  config: StochasticConfig;
  summaries: MonteCarloPolicySummary[];
  phaseSummaries: MonteCarloPhaseSummary[];
  faultSummaries: MonteCarloFaultSummary[];
} {
  const cfg: StochasticConfig = {
    trialsPerPolicy: 1000,
    seed: 20261203,
    revocationProbability: 0.65,
    duplicateProbability: 0.35,
    reorderProbability: 0.40,
    reorgProbability: 0.20,
    polReorgProbability: 0.15,
    meanReorgDepth: 1.5,
    ethereumFinalityDepth: 12,
    polygonFinalityDepth: 6,
    maxHoldWindowBlocks: 20,
    silentIssuerProbability: 0.0,
    ...overrides,
  };

  const protocols: ExtendedProtocolId[] = [
    "POLICY_A_ORDER_TIME",
    "POLICY_B_TRANSFER_RECHECK",
    "HTLC_ATOMIC_SWAP",
    "POLICY_C_VERSIONED_EPOCH",
  ];
  const phases: RevocationTimingPhase[] = [
    "NONE",
    "PRE_COMMIT",
    "UNFINALIZED",
    "POST_FINALITY",
  ];
  const faultClasses: Rq4FaultClass[] = [
    "CLEAN_IN_ORDER",
    "DELAYED_REORDERED",
    "DUPLICATE_REPLAY",
    "ETH_REORG",
    "POLYGON_REORG",
  ];

  const summaries: MonteCarloPolicySummary[] = [];
  const phaseSummaries: MonteCarloPhaseSummary[] = [];
  const faultSummaries: MonteCarloFaultSummary[] = [];

  for (let pIdx = 0; pIdx < protocols.length; pIdx++) {
    const protocol = protocols[pIdx];
    const rng = createRng(cfg.seed + pIdx * 9973);
    const polAuxRng = createRng((cfg.seed ^ ((pIdx + 1) * 0x517cc1b7)) >>> 0);

    let safe = 0;
    let s1Fail = 0;
    let s2Fail = 0;
    let s3Fail = 0;
    let s4Fail = 0;
    let s5Fail = 0;
    let settledCount = 0;
    const latencies: number[] = [];

    type TrialOutcome = ReturnType<typeof simulateSingleTrial>;
    const byPhase = new Map<RevocationTimingPhase, TrialOutcome[]>();
    for (const ph of phases) {
      byPhase.set(ph, []);
    }
    const byFault = new Map<Rq4FaultClass, TrialOutcome[]>();
    for (const fc of faultClasses) {
      byFault.set(fc, []);
    }

    for (let i = 0; i < cfg.trialsPerPolicy; i++) {
      const res = simulateSingleTrial(protocol, cfg, rng, polAuxRng);
      const allSafe = res.s1 && res.s2 && res.s3 && res.s4 && res.s5;
      if (allSafe) safe += 1;
      if (!res.s1) s1Fail += 1;
      if (!res.s2) s2Fail += 1;
      if (!res.s3) s3Fail += 1;
      if (!res.s4) s4Fail += 1;
      if (!res.s5) s5Fail += 1;
      if (res.settled) settledCount += 1;
      latencies.push(res.latencySec);
      byPhase.get(res.revPhase)!.push(res);

      const clean =
        !res.hasEthReorg &&
        !res.hasPolReorg &&
        !res.msgDelayedOrReordered &&
        !res.msgDuplicated;
      if (clean) byFault.get("CLEAN_IN_ORDER")!.push(res);
      if (res.msgDelayedOrReordered) byFault.get("DELAYED_REORDERED")!.push(res);
      if (res.msgDuplicated) byFault.get("DUPLICATE_REPLAY")!.push(res);
      if (res.hasEthReorg) byFault.get("ETH_REORG")!.push(res);
      if (res.hasPolReorg) byFault.get("POLYGON_REORG")!.push(res);
    }

    latencies.sort((a, b) => a - b);
    const n = cfg.trialsPerPolicy;
    const safeCi = wilsonCi95(safe, n, 4);
    const liveCi = wilsonCi95(settledCount, n, 4);
    const latCi = meanCi95(latencies, 2);

    summaries.push({
      protocol,
      trials: n,
      safetyPassRate: safeCi.rate,
      safetyCi95Low: safeCi.ci95Low,
      safetyCi95High: safeCi.ci95High,
      s1ViolationRate: Number((s1Fail / n).toFixed(4)),
      s2ViolationRate: Number((s2Fail / n).toFixed(4)),
      s2ViolationCount: s2Fail,
      s3ViolationRate: Number((s3Fail / n).toFixed(4)),
      s4ViolationRate: Number((s4Fail / n).toFixed(4)),
      s5ViolationRate: Number((s5Fail / n).toFixed(4)),
      livenessCompletionRate: liveCi.rate,
      livenessCi95Low: liveCi.ci95Low,
      livenessCi95High: liveCi.ci95High,
      meanSettlementSeconds: latCi.mean,
      meanLatencyCi95HalfWidth: latCi.ci95HalfWidth,
      latencyStdDevSec: latCi.stdDev,
      p95SettlementSeconds: Number(percentile(latencies, 0.95).toFixed(2)),
    });

    for (const ph of phases) {
      const bucket = byPhase.get(ph)!;
      const bn = Math.max(1, bucket.length);
      const pSafe = bucket.filter((r) => r.s1 && r.s2 && r.s3 && r.s4 && r.s5).length;
      const pSettled = bucket.filter((r) => r.settled).length;
      const pLat = bucket.map((r) => r.latencySec).sort((a, b) => a - b);
      const pSafeCi = wilsonCi95(pSafe, bucket.length, 4);
      const pLatCi = meanCi95(pLat, 2);
      phaseSummaries.push({
        protocol,
        phase: ph,
        trials: bucket.length,
        safetyPassRate: pSafeCi.rate,
        safetyCi95Low: pSafeCi.ci95Low,
        safetyCi95High: pSafeCi.ci95High,
        s1ViolationRate: Number((bucket.filter((r) => !r.s1).length / bn).toFixed(4)),
        s2ViolationRate: Number((bucket.filter((r) => !r.s2).length / bn).toFixed(4)),
        s3ViolationRate: Number((bucket.filter((r) => !r.s3).length / bn).toFixed(4)),
        s4ViolationRate: Number((bucket.filter((r) => !r.s4).length / bn).toFixed(4)),
        s5ViolationRate: Number((bucket.filter((r) => !r.s5).length / bn).toFixed(4)),
        livenessCompletionRate: Number((pSettled / bn).toFixed(4)),
        meanSettlementSeconds: pLatCi.mean,
        meanLatencyCi95HalfWidth: pLatCi.ci95HalfWidth,
        p95SettlementSeconds: Number(percentile(pLat, 0.95).toFixed(2)),
      });
    }

    for (const fc of faultClasses) {
      const fbucket = byFault.get(fc)!;
      const fn = Math.max(1, fbucket.length);
      const fSafe = fbucket.filter((r) => r.s1 && r.s2 && r.s3 && r.s4 && r.s5).length;
      const fSettled = fbucket.filter((r) => r.settled).length;
      const fSafeCi = wilsonCi95(fSafe, fbucket.length, 4);
      faultSummaries.push({
        protocol,
        faultClass: fc,
        trials: fbucket.length,
        safetyPassRate: fSafeCi.rate,
        safetyCi95Low: fSafeCi.ci95Low,
        safetyCi95High: fSafeCi.ci95High,
        s1ViolationRate: Number((fbucket.filter((r) => !r.s1).length / fn).toFixed(4)),
        s2ViolationRate: Number((fbucket.filter((r) => !r.s2).length / fn).toFixed(4)),
        s3ViolationRate: Number((fbucket.filter((r) => !r.s3).length / fn).toFixed(4)),
        s4ViolationRate: Number((fbucket.filter((r) => !r.s4).length / fn).toFixed(4)),
        s5ViolationRate: Number((fbucket.filter((r) => !r.s5).length / fn).toFixed(4)),
        livenessCompletionRate: Number((fSettled / fn).toFixed(4)),
      });
    }
  }

  return { config: cfg, summaries, phaseSummaries, faultSummaries };
}

export function runFinalityParetoSweep(
  trials = 500,
  seed = 771122
): ParetoDepthPoint[] {
  const depths = [1, 2, 3, 6, 12, 24, 64];
  const protocols: Array<"POLICY_B_TRANSFER_RECHECK" | "POLICY_C_VERSIONED_EPOCH"> = [
    "POLICY_B_TRANSFER_RECHECK",
    "POLICY_C_VERSIONED_EPOCH",
  ];
  const points: ParetoDepthPoint[] = [];

  for (const kEth of depths) {
    for (let pIdx = 0; pIdx < protocols.length; pIdx++) {
      const protocol = protocols[pIdx];
      const rng = createRng(seed + kEth * 131 + pIdx * 17);
      const cfg: StochasticConfig = {
        trialsPerPolicy: trials,
        seed,
        revocationProbability: 0.5,
        duplicateProbability: 0.3,
        reorderProbability: 0.35,
        reorgProbability: 0.25,
        meanReorgDepth: 2.2,
        ethereumFinalityDepth: kEth,
        polygonFinalityDepth: 6,
        maxHoldWindowBlocks: 20,
        silentIssuerProbability: 0,
      };

      let safe = 0;
      let reorgFail = 0;
      const latencies: number[] = [];

      for (let i = 0; i < trials; i++) {
        const res = simulateSingleTrial(protocol, cfg, rng);
        if (res.s1 && res.s2 && res.s3 && res.s4 && res.s5) safe += 1;
        if (!res.s2) reorgFail += 1;
        latencies.push(res.latencySec);
      }

      latencies.sort((a, b) => a - b);
      const safeCi = wilsonCi95(safe, trials, 4);
      const latCi = meanCi95(latencies, 2);
      points.push({
        ethereumFinalityDepth: kEth,
        protocol,
        trials,
        safetyPassRate: safeCi.rate,
        safetyCi95Low: safeCi.ci95Low,
        safetyCi95High: safeCi.ci95High,
        reorgViolationRate: Number((reorgFail / trials).toFixed(4)),
        meanSettlementSeconds: latCi.mean,
        meanLatencyCi95HalfWidth: latCi.ci95HalfWidth,
        p95SettlementSeconds: Number(percentile(latencies, 0.95).toFixed(2)),
      });
    }
  }

  return points;
}

const ALL_EXTENDED_PROTOCOLS: ExtendedProtocolId[] = [
  "POLICY_A_ORDER_TIME",
  "POLICY_B_TRANSFER_RECHECK",
  "HTLC_ATOMIC_SWAP",
  "POLICY_C_VERSIONED_EPOCH",
];

function summarizeRq5TrialBatch(
  protocol: ExtendedProtocolId,
  cfg: StochasticConfig,
  rng: () => number,
  auxRng: () => number,
  trials: number
) {
  let preSafe = 0;
  let preSettled = 0;
  let preHeld = 0;
  let postNativeSafe = 0;
  let postNativeSettled = 0;
  let postMptSettled = 0;
  let prematureDeferred = 0;
  let withinHoldWindow = 0;
  let s1Fail = 0;
  let s2Fail = 0;
  let s3Fail = 0;
  let s4Fail = 0;
  const durations: number[] = [];

  for (let i = 0; i < trials; i++) {
    const res = simulateSingleTrial(protocol, cfg, rng, auxRng, auxRng);
    if (res.s1 && res.s2 && res.s3 && res.s4 && res.s5) preSafe += 1;
    if (res.settled) preSettled += 1;
    else preHeld += 1;
    if (
      res.postNativeS1 &&
      res.postNativeS2 &&
      res.postNativeS3 &&
      res.postNativeS4 &&
      res.postNativeS5
    ) {
      postNativeSafe += 1;
    }
    if (res.postNativeSettled) postNativeSettled += 1;
    if (res.postMptSettled) postMptSettled += 1;
    if (res.prematureDeferred) prematureDeferred += 1;
    if (res.withinHoldWindow) withinHoldWindow += 1;
    if (!res.postNativeS1) s1Fail += 1;
    if (!res.postNativeS2) s2Fail += 1;
    if (!res.postNativeS3) s3Fail += 1;
    if (!res.postNativeS4) s4Fail += 1;
    durations.push(res.latencySec);
  }

  return {
    preSafeCi: wilsonCi95(preSafe, trials, 4),
    preLiveCi: wilsonCi95(preSettled, trials, 4),
    postNativeSafeCi: wilsonCi95(postNativeSafe, trials, 4),
    postNativeLiveCi: wilsonCi95(postNativeSettled, trials, 4),
    postMptLiveCi: wilsonCi95(postMptSettled, trials, 4),
    safeHoldRate: Number((preHeld / trials).toFixed(4)),
    prematureDeferredRate: Number((prematureDeferred / trials).toFixed(4)),
    withinHoldWindowRate: Number((withinHoldWindow / trials).toFixed(4)),
    s1ViolationRate: Number((s1Fail / trials).toFixed(4)),
    s2ViolationRate: Number((s2Fail / trials).toFixed(4)),
    s3ViolationRate: Number((s3Fail / trials).toFixed(4)),
    s4ViolationRate: Number((s4Fail / trials).toFixed(4)),
    durCi: meanCi95(durations, 2),
  };
}

export function runBoundedHoldLivenessSweep(
  trials = 500,
  seed = 994411
): LivenessSweepPoint[] {
  const regimes = [
    { silentIssuerProbability: 0.0, meanIssuerDelayBlocks: 3 },
    { silentIssuerProbability: 0.05, meanIssuerDelayBlocks: 6 },
    { silentIssuerProbability: 0.15, meanIssuerDelayBlocks: 10 },
    { silentIssuerProbability: 0.30, meanIssuerDelayBlocks: 15 },
  ];

  const out: LivenessSweepPoint[] = [];
  for (let idx = 0; idx < regimes.length; idx++) {
    const reg = regimes[idx];
    for (let pIdx = 0; pIdx < ALL_EXTENDED_PROTOCOLS.length; pIdx++) {
      const protocol = ALL_EXTENDED_PROTOCOLS[pIdx];
      const rng = createRng(seed + idx * 409 + pIdx * 97);
      const auxRng = createRng((seed ^ ((idx + 1) * 0x9e3779b9) ^ (pIdx * 0x85ebca6b)) >>> 0);
      const cfg: StochasticConfig = {
        trialsPerPolicy: trials,
        seed,
        revocationProbability: 0.65,
        duplicateProbability: 0.35,
        reorderProbability: 0.40,
        reorgProbability: 0.20,
        polReorgProbability: 0.15,
        meanReorgDepth: 1.5,
        ethereumFinalityDepth: 12,
        polygonFinalityDepth: 6,
        maxHoldWindowBlocks: 20,
        silentIssuerProbability: reg.silentIssuerProbability,
        meanIssuerDelayBlocks: reg.meanIssuerDelayBlocks,
        enforceRq5Bounds: true,
      };

      const s = summarizeRq5TrialBatch(protocol, cfg, rng, auxRng, trials);
      out.push({
        protocol,
        silentIssuerProbability: reg.silentIssuerProbability,
        meanIssuerDelayBlocks: reg.meanIssuerDelayBlocks,
        trials,
        safetyPassRate: s.preSafeCi.rate,
        safetyCi95Low: s.preSafeCi.ci95Low,
        safetyCi95High: s.preSafeCi.ci95High,
        livenessCompletionRate: s.preLiveCi.rate,
        livenessCi95Low: s.preLiveCi.ci95Low,
        livenessCi95High: s.preLiveCi.ci95High,
        postEscalationNativeSafetyRate: s.postNativeSafeCi.rate,
        postEscalationNativeSafetyCi95Low: s.postNativeSafeCi.ci95Low,
        postEscalationNativeSafetyCi95High: s.postNativeSafeCi.ci95High,
        postEscalationNativeLivenessRate: s.postNativeLiveCi.rate,
        postEscalationNativeLivenessCi95Low: s.postNativeLiveCi.ci95Low,
        postEscalationNativeLivenessCi95High: s.postNativeLiveCi.ci95High,
        postEscalationMptLivenessRate: s.postMptLiveCi.rate,
        postEscalationMptLivenessCi95Low: s.postMptLiveCi.ci95Low,
        postEscalationMptLivenessCi95High: s.postMptLiveCi.ci95High,
        safeHoldRate: s.safeHoldRate,
        meanHoldDurationSeconds: s.durCi.mean,
        meanDurationCi95HalfWidth: s.durCi.ci95HalfWidth,
      });
    }
  }

  return out;
}

export function runRq5BoundSweeps(
  trials = 500,
  seed = 995522
): Rq5BoundSweepPoint[] {
  const out: Rq5BoundSweepPoint[] = [];
  const ethDepth = 12;
  const polDepth = 6;
  const finalitySumBlocks = ethDepth + polDepth;

  const sweepSpecs: Array<{
    axis: Rq5BoundAxis;
    paramName: "holdTimeoutBlocks" | "messageDropProbability" | "relayerCrashProbability";
    values: number[];
    buildConfig: (val: number) => StochasticConfig;
  }> = [
    {
      axis: "TIMEOUT_VS_FINALITY",
      paramName: "holdTimeoutBlocks",
      values: [6, 12, 18, 24, 36],
      buildConfig: (tHold) => ({
        trialsPerPolicy: trials,
        seed,
        revocationProbability: 0.50,
        duplicateProbability: 0.30,
        reorderProbability: 0.35,
        reorgProbability: 0.20,
        polReorgProbability: 0.15,
        meanReorgDepth: 1.5,
        ethereumFinalityDepth: ethDepth,
        polygonFinalityDepth: polDepth,
        maxHoldWindowBlocks: tHold,
        silentIssuerProbability: 0.15,
        meanIssuerDelayBlocks: 10,
        enforceRq5Bounds: true,
      }),
    },
    {
      axis: "MESSAGE_DROP",
      paramName: "messageDropProbability",
      values: [0.0, 0.05, 0.15, 0.30],
      buildConfig: (dropProb) => ({
        trialsPerPolicy: trials,
        seed,
        revocationProbability: 0.50,
        duplicateProbability: 0.30,
        reorderProbability: 0.35,
        reorgProbability: 0.20,
        polReorgProbability: 0.15,
        meanReorgDepth: 1.5,
        ethereumFinalityDepth: ethDepth,
        polygonFinalityDepth: polDepth,
        maxHoldWindowBlocks: 24,
        silentIssuerProbability: 0.10,
        meanIssuerDelayBlocks: 6,
        messageDropProbability: dropProb,
        enforceRq5Bounds: true,
      }),
    },
    {
      axis: "RELAYER_CRASH",
      paramName: "relayerCrashProbability",
      values: [0.0, 0.10, 0.25, 0.50, 1.0],
      buildConfig: (crashProb) => ({
        trialsPerPolicy: trials,
        seed,
        revocationProbability: 0.50,
        duplicateProbability: 0.30,
        reorderProbability: 0.35,
        reorgProbability: 0.20,
        polReorgProbability: 0.15,
        meanReorgDepth: 1.5,
        ethereumFinalityDepth: ethDepth,
        polygonFinalityDepth: polDepth,
        maxHoldWindowBlocks: 24,
        silentIssuerProbability: 0.05,
        meanIssuerDelayBlocks: 6,
        relayerCrashProbability: crashProb,
        enforceRq5Bounds: true,
      }),
    },
  ];

  for (let sIdx = 0; sIdx < sweepSpecs.length; sIdx++) {
    const spec = sweepSpecs[sIdx];
    for (let vIdx = 0; vIdx < spec.values.length; vIdx++) {
      const val = spec.values[vIdx];
      const cfg = spec.buildConfig(val);
      for (let pIdx = 0; pIdx < ALL_EXTENDED_PROTOCOLS.length; pIdx++) {
        const protocol = ALL_EXTENDED_PROTOCOLS[pIdx];
        const rng = createRng(seed + sIdx * 10007 + vIdx * 313 + pIdx * 53);
        const auxRng = createRng((seed ^ ((sIdx + 1) * 0x517cc1b7) ^ (vIdx * 997) ^ (pIdx * 131)) >>> 0);
        const s = summarizeRq5TrialBatch(protocol, cfg, rng, auxRng, trials);

        out.push({
          axis: spec.axis,
          protocol,
          paramName: spec.paramName,
          paramValue: val,
          finalitySumBlocks,
          prematureTimeoutRegion: cfg.maxHoldWindowBlocks <= finalitySumBlocks,
          trials,
          preEscalationSafetyRate: s.preSafeCi.rate,
          preEscalationLivenessRate: s.preLiveCi.rate,
          postEscalationNativeSafetyRate: s.postNativeSafeCi.rate,
          postEscalationNativeSafetyCi95Low: s.postNativeSafeCi.ci95Low,
          postEscalationNativeSafetyCi95High: s.postNativeSafeCi.ci95High,
          postEscalationNativeLivenessRate: s.postNativeLiveCi.rate,
          postEscalationNativeLivenessCi95Low: s.postNativeLiveCi.ci95Low,
          postEscalationNativeLivenessCi95High: s.postNativeLiveCi.ci95High,
          postEscalationMptLivenessRate: s.postMptLiveCi.rate,
          postEscalationMptLivenessCi95Low: s.postMptLiveCi.ci95Low,
          postEscalationMptLivenessCi95High: s.postMptLiveCi.ci95High,
          withinHoldWindowRate: s.withinHoldWindowRate,
          prematureDeferredRate: s.prematureDeferredRate,
          s1ViolationRate: s.s1ViolationRate,
          s2ViolationRate: s.s2ViolationRate,
          s3ViolationRate: s.s3ViolationRate,
          s4ViolationRate: s.s4ViolationRate,
          meanDurationSeconds: s.durCi.mean,
          meanDurationCi95HalfWidth: s.durCi.ci95HalfWidth,
        });
      }
    }
  }

  return out;
}

export function runTestnetCalibratedComparison(
  calibration: TestnetCalibrationArtifact,
  trialsPerPolicy = 500
): CalibratedRegimeResult[] {
  const ethMean = calibration.sepolia.blockTimeMeanSec || 12;
  const ethStd = calibration.sepolia.blockTimeStdSec || 2;
  const polMean = calibration.amoy.blockTimeMeanSec || 1;
  const polStd = calibration.amoy.blockTimeStdSec || 0.2;
  const rpcSec = Number(
    (
      (calibration.sepolia.rpcLatencyMeanMs + calibration.amoy.rpcLatencyMeanMs) /
      1000
    ).toFixed(3)
  );

  const safeDepth = Math.max(1, calibration.sepolia.safeLagBlocks || 32);
  const finDepth = Math.max(1, calibration.sepolia.finalizedLagBlocks || 64);
  const borDepth = Math.max(1, calibration.amoy.borFinalizedLagBlocks || 2);
  const rootChainDepth = Math.max(
    borDepth,
    calibration.amoy.rootChainCheckpointLagBlocks ?? 1800
  );

  const regimes: Array<{
    regimeId: string;
    regimeLabel: string;
    ethDepth: number;
    polDepth: number;
    ethBlockTime: number;
    ethBlockStd: number;
    polBlockTime: number;
    polBlockStd: number;
    rpc: number;
  }> = [
    {
      regimeId: "LOCAL_DEV_SIM",
      regimeLabel: "Local Hardhat Baseline (k_ETH=3, k_POL=3, 12s/2s)",
      ethDepth: 3,
      polDepth: 3,
      ethBlockTime: 12,
      ethBlockStd: 0,
      polBlockTime: 2,
      polBlockStd: 0,
      rpc: 0,
    },
    {
      regimeId: "SEPOLIA_SAFE_AMOY_BOR",
      regimeLabel: `Sepolia Safe (${safeDepth} blk) + Amoy Bor (${borDepth} blk)`,
      ethDepth: safeDepth,
      polDepth: borDepth,
      ethBlockTime: ethMean,
      ethBlockStd: ethStd,
      polBlockTime: polMean,
      polBlockStd: polStd,
      rpc: rpcSec,
    },
    {
      regimeId: "SEPOLIA_FINALIZED_AMOY_BOR",
      regimeLabel: `Sepolia Finalized (${finDepth} blk) + Amoy Bor (${borDepth} blk)`,
      ethDepth: finDepth,
      polDepth: borDepth,
      ethBlockTime: ethMean,
      ethBlockStd: ethStd,
      polBlockTime: polMean,
      polBlockStd: polStd,
      rpc: rpcSec,
    },
    {
      regimeId: "SEPOLIA_FINALIZED_AMOY_ROOTCHAIN",
      regimeLabel: `Sepolia Finalized (${finDepth} blk) + Amoy L1 RootChain (${rootChainDepth} blk)`,
      ethDepth: finDepth,
      polDepth: rootChainDepth,
      ethBlockTime: ethMean,
      ethBlockStd: ethStd,
      polBlockTime: polMean,
      polBlockStd: polStd,
      rpc: rpcSec,
    },
  ];

  return regimes.map((r) => {
    const mc = runMonteCarloFaultInjection({
      trialsPerPolicy,
      ethereumFinalityDepth: r.ethDepth,
      polygonFinalityDepth: r.polDepth,
      ethBlockTimeMeanSec: r.ethBlockTime,
      ethBlockTimeStdSec: r.ethBlockStd,
      polBlockTimeMeanSec: r.polBlockTime,
      polBlockTimeStdSec: r.polBlockStd,
      rpcOverheadSec: r.rpc,
      calibrationLabel: r.regimeId,
    });
    return {
      regimeId: r.regimeId,
      regimeLabel: r.regimeLabel,
      ethereumFinalityDepth: r.ethDepth,
      polygonFinalityDepth: r.polDepth,
      ethBlockTimeSec: r.ethBlockTime,
      polBlockTimeSec: r.polBlockTime,
      summaries: mc.summaries,
    };
  });
}
