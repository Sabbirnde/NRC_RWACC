import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { resolveWorkspaceRoot } from "@rwa/shared";

export interface TestnetCalibrationArtifact {
  measuredAtIso: string;
  source: "LIVE_PUBLIC_TESTNET" | "FALLBACK_BASELINE";
  endpoints: {
    sepoliaRpcUrl: string;
    sepoliaBeaconApiUrl: string;
    amoyRpcUrl: string;
    sepoliaRootChainProxy: string;
  };
  sepolia: {
    chainId: number;
    latestBlock: number;
    safeBlock: number;
    finalizedBlock: number;
    safeLagBlocks: number;
    safeLagSeconds: number;
    finalizedLagBlocks: number;
    finalizedLagSeconds: number;
    beaconJustifiedEpoch: number | null;
    beaconFinalizedEpoch: number | null;
    blockTimeSamples: number;
    blockTimeMeanSec: number;
    blockTimeStdSec: number;
    rpcLatencyMeanMs: number;
  };
  amoy: {
    chainId: number;
    latestBlock: number;
    borFinalizedBlock: number;
    borFinalizedLagBlocks: number;
    borFinalizedLagSeconds: number;
    blockTimeSamples: number;
    blockTimeMeanSec: number;
    blockTimeStdSec: number;
    rpcLatencyMeanMs: number;
    rootChainLastChildBlock: number | null;
    rootChainCurrentHeaderBlock: number | null;
    rootChainCheckpointLagBlocks: number | null;
    rootChainCheckpointLagSeconds: number | null;
    observedCheckpointIntervalsSec: number[];
    meanCheckpointIntervalSec: number | null;
  };
}

const DEFAULT_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const DEFAULT_SEPOLIA_BEACON = "https://ethereum-sepolia-beacon-api.publicnode.com";
const DEFAULT_AMOY_RPC = "https://polygon-amoy-bor-rpc.publicnode.com";
const DEFAULT_ROOTCHAIN_PROXY = "0xbd07D7E1E93c8d4b2a261327F3C28a8EA7167209";

function meanStd(values: number[]): { mean: number; std: number } {
  if (values.length === 0) return { mean: 0, std: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return {
    mean: Number(mean.toFixed(3)),
    std: Number(Math.sqrt(variance).toFixed(3)),
  };
}

async function rpcJson(
  url: string,
  method: string,
  params: unknown[]
): Promise<{ result: any; latencyMs: number }> {
  const t0 = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const latencyMs = Date.now() - t0;
  if (!res.ok) {
    throw new Error(`RPC HTTP ${res.status} from ${url}`);
  }
  const body = (await res.json()) as { result?: any; error?: { message: string } };
  if (body.error) {
    throw new Error(`RPC error (${method}): ${body.error.message}`);
  }
  return { result: body.result, latencyMs };
}

async function sampleBlockTimes(
  rpcUrl: string,
  latestBlockNum: number,
  count: number
): Promise<{ deltas: number[]; latencies: number[] }> {
  const start = Math.max(1, latestBlockNum - count);
  const blockNums: number[] = [];
  for (let b = start; b <= latestBlockNum; b++) blockNums.push(b);

  const fetched = await Promise.all(
    blockNums.map((b) =>
      rpcJson(rpcUrl, "eth_getBlockByNumber", ["0x" + b.toString(16), false])
    )
  );
  const timestamps = fetched.map((f) => Number.parseInt(f.result.timestamp, 16));
  const latencies = fetched.map((f) => f.latencyMs);
  const deltas: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const dt = timestamps[i] - timestamps[i - 1];
    if (dt >= 0) deltas.push(dt);
  }
  return { deltas, latencies };
}

export async function probeLiveTestnetTelemetry(options?: {
  sepoliaRpcUrl?: string;
  sepoliaBeaconApiUrl?: string;
  amoyRpcUrl?: string;
  sepoliaRootChainProxy?: string;
  sampleBlocks?: number;
  saveToDisk?: boolean;
}): Promise<TestnetCalibrationArtifact> {
  const sepoliaRpcUrl =
    options?.sepoliaRpcUrl ?? process.env.SEPOLIA_RPC_URL ?? DEFAULT_SEPOLIA_RPC;
  const sepoliaBeaconApiUrl =
    options?.sepoliaBeaconApiUrl ??
    process.env.SEPOLIA_BEACON_API_URL ??
    DEFAULT_SEPOLIA_BEACON;
  const amoyRpcUrl =
    options?.amoyRpcUrl ?? process.env.AMOY_RPC_URL ?? DEFAULT_AMOY_RPC;
  const sepoliaRootChainProxy =
    options?.sepoliaRootChainProxy ??
    process.env.SEPOLIA_ROOTCHAIN_PROXY ??
    DEFAULT_ROOTCHAIN_PROXY;
  const sampleBlocks = options?.sampleBlocks ?? 15;

  // 1. Sepolia execution tags + block time distribution
  const [sepLatest, sepSafe, sepFinalized] = await Promise.all([
    rpcJson(sepoliaRpcUrl, "eth_getBlockByNumber", ["latest", false]),
    rpcJson(sepoliaRpcUrl, "eth_getBlockByNumber", ["safe", false]),
    rpcJson(sepoliaRpcUrl, "eth_getBlockByNumber", ["finalized", false]),
  ]);

  const sepLatestNum = Number.parseInt(sepLatest.result.number, 16);
  const sepLatestTs = Number.parseInt(sepLatest.result.timestamp, 16);
  const sepSafeNum = Number.parseInt(sepSafe.result.number, 16);
  const sepSafeTs = Number.parseInt(sepSafe.result.timestamp, 16);
  const sepFinalNum = Number.parseInt(sepFinalized.result.number, 16);
  const sepFinalTs = Number.parseInt(sepFinalized.result.timestamp, 16);

  const sepSamples = await sampleBlockTimes(sepoliaRpcUrl, sepLatestNum, sampleBlocks);
  const sepBlockStats = meanStd(sepSamples.deltas);
  const sepRpcStats = meanStd([
    sepLatest.latencyMs,
    sepSafe.latencyMs,
    sepFinalized.latencyMs,
    ...sepSamples.latencies,
  ]);

  // 2. Sepolia Beacon REST finality checkpoints
  let beaconJustifiedEpoch: number | null = null;
  let beaconFinalizedEpoch: number | null = null;
  try {
    const bRes = await fetch(
      `${sepoliaBeaconApiUrl}/eth/v1/beacon/states/head/finality_checkpoints`
    );
    if (bRes.ok) {
      const bJson = (await bRes.json()) as any;
      beaconJustifiedEpoch = Number(bJson?.data?.current_justified?.epoch ?? null);
      beaconFinalizedEpoch = Number(bJson?.data?.finalized?.epoch ?? null);
    }
  } catch {
    // Non-fatal if beacon REST rate-limits
  }

  // 3. Polygon Amoy Bor execution tags + block time distribution
  const [amoyLatest, amoyFinalized] = await Promise.all([
    rpcJson(amoyRpcUrl, "eth_getBlockByNumber", ["latest", false]),
    rpcJson(amoyRpcUrl, "eth_getBlockByNumber", ["finalized", false]),
  ]);
  const amoyLatestNum = Number.parseInt(amoyLatest.result.number, 16);
  const amoyLatestTs = Number.parseInt(amoyLatest.result.timestamp, 16);
  const amoyFinalNum = Number.parseInt(amoyFinalized.result.number, 16);
  const amoyFinalTs = Number.parseInt(amoyFinalized.result.timestamp, 16);

  const amoySamples = await sampleBlockTimes(amoyRpcUrl, amoyLatestNum, sampleBlocks);
  const amoyBlockStats = meanStd(amoySamples.deltas);
  const amoyRpcStats = meanStd([
    amoyLatest.latencyMs,
    amoyFinalized.latencyMs,
    ...amoySamples.latencies,
  ]);

  // 4. Polygon Amoy L1 RootChainProxy checkpoint height & interval on Sepolia
  let rootChainLastChildBlock: number | null = null;
  let rootChainCurrentHeaderBlock: number | null = null;
  let rootChainCheckpointLagBlocks: number | null = null;
  let rootChainCheckpointLagSeconds: number | null = null;
  const observedCheckpointIntervalsSec: number[] = [];

  try {
    const sepProvider = new ethers.JsonRpcProvider(sepoliaRpcUrl);
    const rootContract = new ethers.Contract(
      sepoliaRootChainProxy,
      [
        "function getLastChildBlock() view returns (uint256)",
        "function currentHeaderBlock() view returns (uint256)",
        "event NewHeaderBlock(address indexed proposer, uint256 indexed headerBlockId, uint256 indexed reward, uint256 start, uint256 end, bytes32 root)",
      ],
      sepProvider
    );
    const [lastChild, currHeader] = await Promise.all([
      rootContract.getLastChildBlock(),
      rootContract.currentHeaderBlock(),
    ]);
    rootChainLastChildBlock = Number(lastChild);
    rootChainCurrentHeaderBlock = Number(currHeader);
    rootChainCheckpointLagBlocks = Math.max(0, amoyLatestNum - rootChainLastChildBlock);
    rootChainCheckpointLagSeconds = Number(
      (
        rootChainCheckpointLagBlocks *
        (amoyBlockStats.mean > 0 ? amoyBlockStats.mean : 2)
      ).toFixed(1)
    );

    const lookback = Math.max(0, sepLatestNum - 450);
    const logs = await rootContract.queryFilter(
      rootContract.filters.NewHeaderBlock(),
      lookback,
      sepLatestNum
    );
    if (logs.length >= 2) {
      const recentLogs = logs.slice(-6);
      const blocks = await Promise.all(
        recentLogs.map((l) => sepProvider.getBlock(l.blockNumber))
      );
      for (let i = 1; i < blocks.length; i++) {
        if (blocks[i] && blocks[i - 1]) {
          observedCheckpointIntervalsSec.push(
            blocks[i]!.timestamp - blocks[i - 1]!.timestamp
          );
        }
      }
    }
  } catch {
    // Non-fatal if RootChain log query hits RPC window limits
  }

  const ckptStats = meanStd(observedCheckpointIntervalsSec);

  const artifact: TestnetCalibrationArtifact = {
    measuredAtIso: new Date().toISOString(),
    source: "LIVE_PUBLIC_TESTNET",
    endpoints: {
      sepoliaRpcUrl,
      sepoliaBeaconApiUrl,
      amoyRpcUrl,
      sepoliaRootChainProxy,
    },
    sepolia: {
      chainId: 11155111,
      latestBlock: sepLatestNum,
      safeBlock: sepSafeNum,
      finalizedBlock: sepFinalNum,
      safeLagBlocks: Math.max(0, sepLatestNum - sepSafeNum),
      safeLagSeconds: Math.max(0, sepLatestTs - sepSafeTs),
      finalizedLagBlocks: Math.max(0, sepLatestNum - sepFinalNum),
      finalizedLagSeconds: Math.max(0, sepLatestTs - sepFinalTs),
      beaconJustifiedEpoch,
      beaconFinalizedEpoch,
      blockTimeSamples: sepSamples.deltas.length,
      blockTimeMeanSec: sepBlockStats.mean,
      blockTimeStdSec: sepBlockStats.std,
      rpcLatencyMeanMs: sepRpcStats.mean,
    },
    amoy: {
      chainId: 80002,
      latestBlock: amoyLatestNum,
      borFinalizedBlock: amoyFinalNum,
      borFinalizedLagBlocks: Math.max(0, amoyLatestNum - amoyFinalNum),
      borFinalizedLagSeconds: Math.max(0, amoyLatestTs - amoyFinalTs),
      blockTimeSamples: amoySamples.deltas.length,
      blockTimeMeanSec: amoyBlockStats.mean,
      blockTimeStdSec: amoyBlockStats.std,
      rpcLatencyMeanMs: amoyRpcStats.mean,
      rootChainLastChildBlock,
      rootChainCurrentHeaderBlock,
      rootChainCheckpointLagBlocks,
      rootChainCheckpointLagSeconds,
      observedCheckpointIntervalsSec,
      meanCheckpointIntervalSec:
        observedCheckpointIntervalsSec.length > 0 ? ckptStats.mean : null,
    },
  };

  if (options?.saveToDisk !== false) {
    const root = resolveWorkspaceRoot();
    const outDir = path.join(root, "artifacts", "testnet-telemetry");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "empirical-calibration.json"),
      JSON.stringify(artifact, null, 2) + "\n",
      "utf8"
    );
  }

  return artifact;
}

export function loadSavedTestnetCalibration(
  workspaceRoot?: string
): TestnetCalibrationArtifact | null {
  const root = workspaceRoot ?? resolveWorkspaceRoot();
  const filePath = path.join(
    root,
    "artifacts",
    "testnet-telemetry",
    "empirical-calibration.json"
  );
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as TestnetCalibrationArtifact;
}
