import os from "node:os";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { PolicyId } from "@rwa/shared";
import {
  executeFuzzChunk,
  type FuzzChunkRequest,
  type FuzzChunkResult,
  type FuzzFaultClass,
  type FuzzRevocationPhase,
  type FuzzTrialViolation,
} from "./evm-fuzz-core.js";
import { wilsonCi95 } from "./stats-ci.js";

export type { FuzzFaultClass, FuzzRevocationPhase, FuzzTrialViolation };

export interface FuzzConfig {
  trialsPerPolicy: number;
  seed: number;
  workers?: number;
  chunkSize?: number;
}

export interface FuzzPolicySummary {
  policyId: PolicyId;
  trials: number;
  passedAllInvariants: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  reorgsExecuted: number;
  polReorgsExecuted: number;
  forgedRejectedCount: number;
  duplicateReplaysBlocked: number;
  livenessSettledCount: number;
  safeHoldCount: number;
  tlaConformanceMatched: boolean;
  durationMs: number;
  sampleViolations: FuzzTrialViolation[];
}

export interface FuzzPhaseSummary {
  policyId: PolicyId;
  phase: FuzzRevocationPhase;
  trials: number;
  passedAllInvariants: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  reorgsExecuted: number;
  forgedRejectedCount: number;
  livenessSettledCount: number;
  safeHoldCount: number;
}

export interface FuzzFaultSummary {
  policyId: PolicyId;
  faultClass: FuzzFaultClass;
  trials: number;
  passedAllInvariants: number;
  safetyPassRate: number;
  safetyCi95Low: number;
  safetyCi95High: number;
  s1Violations: number;
  s2Violations: number;
  s3Violations: number;
  s4Violations: number;
  s5Violations: number;
  livenessSettledCount: number;
  safeHoldCount: number;
}

export interface EvmFuzzSuiteResult {
  config: FuzzConfig;
  workersUsed: number;
  totalLiveEvmTraces: number;
  totalDurationMs: number;
  summaries: FuzzPolicySummary[];
  phaseSummaries: FuzzPhaseSummary[];
  faultSummaries: FuzzFaultSummary[];
}

interface WorkerResponseMsg {
  ok: boolean;
  result?: FuzzChunkResult;
  error?: string;
}

/**
 * Runs chunks across a bounded pool of forked Node subprocesses so each child
 * owns an isolated Hardhat EDR tracing context without contention or duplicate tracing warnings.
 */
async function runForkPool(
  chunks: FuzzChunkRequest[],
  concurrency: number
): Promise<FuzzChunkResult[]> {
  const workerPath = fileURLToPath(new URL("./evm-fuzz-worker.js", import.meta.url));
  const results = new Array<FuzzChunkResult>(chunks.length);
  let cursor = 0;

  async function spawnWorkerLoop(): Promise<void> {
    const child = fork(workerPath, [], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      execArgv: [],
    });

    try {
      while (cursor < chunks.length) {
        const idx = cursor++;
        const req = chunks[idx];
        results[idx] = await new Promise<FuzzChunkResult>((resolve, reject) => {
          const onMsg = (msg: WorkerResponseMsg) => {
            cleanup();
            if (msg.ok && msg.result) {
              resolve(msg.result);
            } else {
              reject(new Error(msg.error ?? "Unknown fuzz worker failure"));
            }
          };
          const onErr = (err: Error) => {
            cleanup();
            reject(err);
          };
          const onExit = (code: number | null) => {
            cleanup();
            reject(new Error(`evm-fuzz-worker exited unexpectedly with code ${code}`));
          };
          const cleanup = () => {
            child.off("message", onMsg);
            child.off("error", onErr);
            child.off("exit", onExit);
          };
          child.once("message", onMsg);
          child.once("error", onErr);
          child.once("exit", onExit);
          child.send(req);
        });
      }
    } finally {
      child.kill();
    }
  }

  const poolSize = Math.min(concurrency, Math.max(1, chunks.length));
  await Promise.all(Array.from({ length: poolSize }, () => spawnWorkerLoop()));
  return results;
}

export async function runLiveEvmFuzzing(
  overrides: Partial<FuzzConfig> = {}
): Promise<EvmFuzzSuiteResult> {
  const cpuCount =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  const defaultWorkers = Math.min(6, Math.max(2, cpuCount - 1));

  const config: FuzzConfig = {
    trialsPerPolicy: 60, // 60 * 3 policies = 180 live dual-EVM adversarial traces
    seed: 20261203,
    workers: defaultWorkers,
    chunkSize: 15,
    ...overrides,
  };

  const policies: PolicyId[] = [
    "POLICY_A_ORDER_TIME",
    "POLICY_B_TRANSFER_RECHECK",
    "POLICY_C_VERSIONED_EPOCH",
  ];

  const chunkSize = Math.max(1, config.chunkSize ?? 15);
  const workerCount = Math.max(1, config.workers ?? defaultWorkers);

  const chunks: FuzzChunkRequest[] = [];
  for (let pIdx = 0; pIdx < policies.length; pIdx++) {
    const policyId = policies[pIdx];
    for (let start = 0; start < config.trialsPerPolicy; start += chunkSize) {
      chunks.push({
        policyId,
        policyIndex: pIdx,
        startIndex: start,
        count: Math.min(chunkSize, config.trialsPerPolicy - start),
        baseSeed: config.seed,
      });
    }
  }

  const startMs = Date.now();
  const chunkResults =
    workerCount === 1
      ? await (async () => {
          const out: FuzzChunkResult[] = [];
          for (const c of chunks) {
            out.push(await executeFuzzChunk(c));
          }
          return out;
        })()
      : await runForkPool(chunks, workerCount);

  const totalDurationMs = Date.now() - startMs;

  const summaries: FuzzPolicySummary[] = policies.map((policyId) => {
    const matching = chunkResults.filter((r) => r.policyId === policyId);
    const trials = matching.reduce((acc, r) => acc + r.trials, 0);
    const passedAll = matching.reduce((acc, r) => acc + r.passedAllInvariants, 0);
    const s1 = matching.reduce((acc, r) => acc + r.s1Violations, 0);
    const s2 = matching.reduce((acc, r) => acc + r.s2Violations, 0);
    const s3 = matching.reduce((acc, r) => acc + r.s3Violations, 0);
    const s4 = matching.reduce((acc, r) => acc + r.s4Violations, 0);
    const s5 = matching.reduce((acc, r) => acc + r.s5Violations, 0);
    const reorgs = matching.reduce((acc, r) => acc + r.reorgsExecuted, 0);
    const polReorgs = matching.reduce((acc, r) => acc + (r.polReorgsExecuted ?? 0), 0);
    const forged = matching.reduce((acc, r) => acc + r.forgedRejectedCount, 0);
    const dups = matching.reduce((acc, r) => acc + r.duplicateReplaysBlocked, 0);
    const settled = matching.reduce((acc, r) => acc + r.livenessSettledCount, 0);
    const safeHold = matching.reduce((acc, r) => acc + r.safeHoldCount, 0);
    const durationSum = matching.reduce((acc, r) => acc + r.durationMs, 0);

    const sampleViolations = matching
      .flatMap((r) => r.sampleViolations)
      .sort((a, b) => a.trialIndex - b.trialIndex)
      .slice(0, 6);

    const ci = wilsonCi95(passedAll, trials, 4);

    return {
      policyId,
      trials,
      passedAllInvariants: passedAll,
      safetyPassRate: ci.rate,
      safetyCi95Low: ci.ci95Low,
      safetyCi95High: ci.ci95High,
      s1Violations: s1,
      s2Violations: s2,
      s3Violations: s3,
      s4Violations: s4,
      s5Violations: s5,
      reorgsExecuted: reorgs,
      polReorgsExecuted: polReorgs,
      forgedRejectedCount: forged,
      duplicateReplaysBlocked: dups,
      livenessSettledCount: settled,
      safeHoldCount: safeHold,
      tlaConformanceMatched:
        policyId === "POLICY_C_VERSIONED_EPOCH"
          ? passedAll === trials
          : passedAll < trials,
      durationMs: durationSum,
      sampleViolations,
    };
  });

  const phases: FuzzRevocationPhase[] = [
    "NONE",
    "PRE_COMMIT",
    "UNFINALIZED_WINDOW",
    "POST_COMMIT",
  ];
  const phaseSummaries: FuzzPhaseSummary[] = [];
  for (const policyId of policies) {
    const matching = chunkResults.filter((r) => r.policyId === policyId);
    for (const ph of phases) {
      const trials = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.trials ?? 0), 0);
      const passedAll = matching.reduce(
        (acc, r) => acc + (r.phaseBuckets?.[ph]?.passedAllInvariants ?? 0),
        0
      );
      const s1 = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.s1Violations ?? 0), 0);
      const s2 = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.s2Violations ?? 0), 0);
      const s3 = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.s3Violations ?? 0), 0);
      const s4 = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.s4Violations ?? 0), 0);
      const s5 = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.s5Violations ?? 0), 0);
      const reorgs = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.reorgsExecuted ?? 0), 0);
      const forged = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.forgedRejectedCount ?? 0), 0);
      const settled = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.livenessSettledCount ?? 0), 0);
      const safeHold = matching.reduce((acc, r) => acc + (r.phaseBuckets?.[ph]?.safeHoldCount ?? 0), 0);
      const pci = wilsonCi95(passedAll, trials, 4);
      phaseSummaries.push({
        policyId,
        phase: ph,
        trials,
        passedAllInvariants: passedAll,
        safetyPassRate: pci.rate,
        safetyCi95Low: pci.ci95Low,
        safetyCi95High: pci.ci95High,
        s1Violations: s1,
        s2Violations: s2,
        s3Violations: s3,
        s4Violations: s4,
        s5Violations: s5,
        reorgsExecuted: reorgs,
        forgedRejectedCount: forged,
        livenessSettledCount: settled,
        safeHoldCount: safeHold,
      });
    }
  }

  const faultClasses: FuzzFaultClass[] = [
    "CLEAN_IN_ORDER",
    "DELAYED_REORDERED",
    "DUPLICATE_REPLAY",
    "ETH_REORG",
    "POLYGON_REORG",
  ];
  const faultSummaries: FuzzFaultSummary[] = [];
  for (const policyId of policies) {
    const matching = chunkResults.filter((r) => r.policyId === policyId);
    for (const fc of faultClasses) {
      const trials = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.trials ?? 0), 0);
      const passedAll = matching.reduce(
        (acc, r) => acc + (r.faultBuckets?.[fc]?.passedAllInvariants ?? 0),
        0
      );
      const s1 = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.s1Violations ?? 0), 0);
      const s2 = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.s2Violations ?? 0), 0);
      const s3 = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.s3Violations ?? 0), 0);
      const s4 = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.s4Violations ?? 0), 0);
      const s5 = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.s5Violations ?? 0), 0);
      const settled = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.livenessSettledCount ?? 0), 0);
      const safeHold = matching.reduce((acc, r) => acc + (r.faultBuckets?.[fc]?.safeHoldCount ?? 0), 0);
      const fci = wilsonCi95(passedAll, trials, 4);
      faultSummaries.push({
        policyId,
        faultClass: fc,
        trials,
        passedAllInvariants: passedAll,
        safetyPassRate: fci.rate,
        safetyCi95Low: fci.ci95Low,
        safetyCi95High: fci.ci95High,
        s1Violations: s1,
        s2Violations: s2,
        s3Violations: s3,
        s4Violations: s4,
        s5Violations: s5,
        livenessSettledCount: settled,
        safeHoldCount: safeHold,
      });
    }
  }

  return {
    config,
    workersUsed: Math.min(workerCount, chunks.length),
    totalLiveEvmTraces: config.trialsPerPolicy * policies.length,
    totalDurationMs,
    summaries,
    phaseSummaries,
    faultSummaries,
  };
}
