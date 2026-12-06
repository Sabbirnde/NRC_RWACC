import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import * as snarkjs from "snarkjs";
import { buildPoseidon, type PoseidonFn } from "circomlibjs";
import { resolveWorkspaceRoot } from "@rwa/shared";

export const EIP712_STATE_ROOT_TYPES = {
  L1StateRootAttestation: [
    { name: "ethBlockNumber", type: "uint256" },
    { name: "blockHash", type: "bytes32" },
    { name: "stateRoot", type: "bytes32" },
    { name: "attestedHeadBlock", type: "uint256" },
    { name: "attestedHeadBlockHash", type: "bytes32" },
  ],
};

export const EIP712_POSEIDON_ROOT_TYPES = {
  L1PoseidonStateRootAttestation: [
    { name: "ethBlockNumber", type: "uint256" },
    { name: "blockHash", type: "bytes32" },
    { name: "stateRoot", type: "bytes32" },
    { name: "poseidonStateRoot", type: "bytes32" },
    { name: "attestedHeadBlock", type: "uint256" },
    { name: "attestedHeadBlockHash", type: "bytes32" },
  ],
};

function toRlpQuantityHex(v: string | number | bigint | undefined | null): Uint8Array | string {
  if (v === undefined || v === null || v === "0x" || v === "0x0") return "0x";
  const b = BigInt(v);
  return b === 0n ? "0x" : ethers.toBeArray(b);
}

/**
 * Encodes an Ethereum JSON-RPC block header into canonical RLP bytes whose
 * `keccak256` digest equals `block.hash` across Frontier through Prague forks.
 */
export function encodeEthereumRlpHeader(block: Record<string, any>): string {
  const fields: Array<string | Uint8Array> = [
    block.parentHash,
    block.sha3Uncles,
    block.miner,
    block.stateRoot,
    block.transactionsRoot,
    block.receiptsRoot,
    block.logsBloom,
    toRlpQuantityHex(block.difficulty),
    toRlpQuantityHex(block.number),
    toRlpQuantityHex(block.gasLimit),
    toRlpQuantityHex(block.gasUsed),
    toRlpQuantityHex(block.timestamp),
    block.extraData,
    block.mixHash,
    block.nonce,
  ];
  if (block.baseFeePerGas !== undefined && block.baseFeePerGas !== null) {
    fields.push(toRlpQuantityHex(block.baseFeePerGas));
  }
  if (block.withdrawalsRoot !== undefined && block.withdrawalsRoot !== null) {
    fields.push(block.withdrawalsRoot);
  }
  if (block.blobGasUsed !== undefined && block.blobGasUsed !== null) {
    fields.push(toRlpQuantityHex(block.blobGasUsed));
  }
  if (block.excessBlobGas !== undefined && block.excessBlobGas !== null) {
    fields.push(toRlpQuantityHex(block.excessBlobGas));
  }
  if (block.parentBeaconBlockRoot !== undefined && block.parentBeaconBlockRoot !== null) {
    fields.push(block.parentBeaconBlockRoot);
  }
  if (block.requestsHash !== undefined && block.requestsHash !== null) {
    fields.push(block.requestsHash);
  }
  const rlp = ethers.encodeRlp(fields);
  if (block.hash && ethers.keccak256(rlp).toLowerCase() !== String(block.hash).toLowerCase()) {
    throw new Error(
      `Encoded RLP header hash mismatch for block ${block.number}: expected ${block.hash}, got ${ethers.keccak256(rlp)}`
    );
  }
  return rlp;
}

/**
 * Extracts a contiguous range of canonical RLP block headers `[fromBlock .. toBlock]`
 * from an Ethereum JSON-RPC / Hardhat EIP-1193 provider.
 */
export async function extractEthereumHeaderChain(
  ethProvider: Eip1193LikeProvider,
  fromBlock: number,
  toBlock: number
): Promise<{
  rlpHeaders: string[];
  targetBlock: Record<string, any>;
  headBlock: Record<string, any>;
}> {
  if (toBlock < fromBlock) {
    throw new Error(`Invalid header range: ${fromBlock}..${toBlock}`);
  }
  const rlpHeaders: string[] = [];
  let targetBlock: Record<string, any> | null = null;
  let headBlock: Record<string, any> | null = null;
  for (let b = fromBlock; b <= toBlock; b++) {
    const blk = await ethProvider.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(b), false],
    });
    if (!blk || !blk.hash) {
      throw new Error(`Missing Ethereum block header #${b}`);
    }
    rlpHeaders.push(encodeEthereumRlpHeader(blk));
    if (b === fromBlock) targetBlock = blk;
    if (b === toBlock) headBlock = blk;
  }
  return {
    rlpHeaders,
    targetBlock: targetBlock!,
    headBlock: headBlock!,
  };
}

export interface MptCommitProofBundle {
  ethBlockNumber: number;
  blockHash: string;
  stateRoot: string;
  accountProof: string[];
  committedSlotProof: string[];
  commitEpochSlotProof: string[];
  committedSlotValue: string;
  commitEpochSlotValue: string;
  calldataBytesEstimate: number;
}

export interface Eip1193LikeProvider {
  request(args: { method: string; params?: unknown[] }): Promise<any>;
}

/**
 * Computes Ethereum L1 storage slot keys for `TokenizedFundShare.tradeCommits[tradeId]`:
 * - Base slot `S = keccak256(abi.encode(tradeId, baseMappingSlot))` stores `bool committed`
 * - Slot `S + 1` stores `uint256 commitEpoch`
 */
export function computeTradeCommitSlots(
  tradeIdBytes32: string,
  baseMappingSlot = 7
): { committedSlot: string; commitEpochSlot: string } {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  const committedSlot = ethers.keccak256(
    abiCoder.encode(["bytes32", "uint256"], [tradeIdBytes32, BigInt(baseMappingSlot)])
  );
  const commitEpochSlot = ethers.toBeHex(BigInt(committedSlot) + 1n, 32);
  return { committedSlot, commitEpochSlot };
}

function proofByteSize(nodes: string[]): number {
  return nodes.reduce((acc, hex) => acc + Math.max(0, (hex.length - 2) / 2), 0);
}

/**
 * Extracts real EIP-1186 `eth_getProof` account + dual storage-slot MPT proofs
 * from an Ethereum JSON-RPC / Hardhat EIP-1193 provider at a given block number.
 */
export async function extractEthereumMptCommitProof(
  ethProvider: Eip1193LikeProvider,
  ethFundShareAddress: string,
  tradeIdBytes32: string,
  blockNumber: number,
  baseMappingSlot = 7
): Promise<MptCommitProofBundle> {
  const blockTag = ethers.toQuantity(blockNumber);
  const block = await ethProvider.request({
    method: "eth_getBlockByNumber",
    params: [blockTag, false],
  });
  if (!block?.hash || !block.stateRoot) {
    throw new Error(`Missing Ethereum block hash or state root at block #${blockNumber}`);
  }

  const { committedSlot, commitEpochSlot } = computeTradeCommitSlots(
    tradeIdBytes32,
    baseMappingSlot
  );

  const proof = await ethProvider.request({
    method: "eth_getProof",
    params: [ethFundShareAddress, [committedSlot, commitEpochSlot], blockTag],
  });

  const accountProof: string[] = proof.accountProof ?? [];
  const committedSlotProof: string[] = proof.storageProof?.[0]?.proof ?? [];
  const commitEpochSlotProof: string[] = proof.storageProof?.[1]?.proof ?? [];

  const calldataBytesEstimate =
    32 +
    proofByteSize(accountProof) +
    proofByteSize(committedSlotProof) +
    proofByteSize(commitEpochSlotProof);

  return {
    ethBlockNumber: blockNumber,
    blockHash: block.hash,
    stateRoot: block.stateRoot,
    accountProof,
    committedSlotProof,
    commitEpochSlotProof,
    committedSlotValue: proof.storageProof?.[0]?.value ?? "0x0",
    commitEpochSlotValue: proof.storageProof?.[1]?.value ?? "0x0",
    calldataBytesEstimate,
  };
}

// ============================================================================
// Compiled Circom 2 + snarkjs Groth16 Poseidon Provers & Verifying Keys
// ============================================================================

export interface CompiledEvmVerifyingKey {
  alpha1: [string, string];
  beta2: [[string, string], [string, string]];
  gamma2: [[string, string], [string, string]];
  delta2: [[string, string], [string, string]];
  ic: [string, string][];
}

export interface CompiledZkCircuitEntry {
  name: string;
  pubInputs: number;
  r1csBytes: number;
  wasmRelPath: string;
  zkeyRelPath: string;
  vkeyRelPath: string;
  rawVk: Record<string, unknown>;
  evmVk: CompiledEvmVerifyingKey;
}

export interface CompiledZkCircuitsManifest {
  generatedAtIso: string;
  curve: string;
  provingSystem: string;
  ptauPower: number;
  circuits: {
    l1StateInclusion: CompiledZkCircuitEntry;
    beaconFinalityCheckpoint: CompiledZkCircuitEntry;
  };
}

let cachedPoseidon: PoseidonFn | null = null;
const manifestCache = new Map<string, CompiledZkCircuitsManifest>();

async function getPoseidon(): Promise<PoseidonFn> {
  if (!cachedPoseidon) {
    cachedPoseidon = await buildPoseidon();
  }
  return cachedPoseidon;
}

export async function computePoseidonHash(inputs: bigint[]): Promise<bigint> {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon(inputs));
}

export function loadCompiledZkCircuitManifest(
  workspaceRoot?: string
): CompiledZkCircuitsManifest {
  const root = workspaceRoot ?? resolveWorkspaceRoot();
  const cached = manifestCache.get(root);
  if (cached) return cached;

  const manifestPath = path.join(
    root,
    "contracts",
    "circuits",
    "build",
    "zk-circuits-manifest.json"
  );
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Compiled Circom artifacts not found at ${manifestPath}. Run 'npm run compile:zk --workspace=@rwa/contracts' first.`
    );
  }
  const parsed = JSON.parse(
    fs.readFileSync(manifestPath, "utf8")
  ) as CompiledZkCircuitsManifest;
  manifestCache.set(root, parsed);
  return parsed;
}

function getCircuitArtifactPaths(
  entry: CompiledZkCircuitEntry,
  workspaceRoot?: string
): { wasmPath: string; zkeyPath: string; rawVk: Record<string, unknown> } {
  const root = workspaceRoot ?? resolveWorkspaceRoot();
  const contractsDir = path.join(root, "contracts");
  return {
    wasmPath: path.join(contractsDir, entry.wasmRelPath),
    zkeyPath: path.join(contractsDir, entry.zkeyRelPath),
    rawVk: entry.rawVk,
  };
}

function formatGroth16ProofForEvm(proof: {
  pi_a: [string, string, string];
  pi_b: [[string, string], [string, string], [string, string]];
  pi_c: [string, string, string];
}): {
  a: [bigint, bigint];
  b: [[bigint, bigint], [bigint, bigint]];
  c: [bigint, bigint];
} {
  return {
    a: [BigInt(proof.pi_a[0]), BigInt(proof.pi_a[1])],
    // EIP-197 expects G2 Fp2 components as [im, re] = [pi_b[i][1], pi_b[i][0]]
    b: [
      [BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])],
      [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])],
    ],
    c: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])],
  };
}

export interface L1CommitLeafInput {
  stateRoot: string;
  ethFundShareAddress: string;
  storageSlotIndex: number;
  tradeIdBytes32: string;
  commitEpoch: bigint;
  committed: bigint;
  blockNumber: bigint;
}

export async function computeL1StateInclusionLeaf(
  entry: L1CommitLeafInput
): Promise<{
  leaf: bigint;
  storageSlotHi: bigint;
  storageSlotLo: bigint;
  stateRootHi: bigint;
  stateRootLo: bigint;
  tradeIdHi: bigint;
  tradeIdLo: bigint;
}> {
  const mask128 = (1n << 128n) - 1n;
  const rootU = BigInt(entry.stateRoot);
  const tradeU = BigInt(entry.tradeIdBytes32);
  const { committedSlot } = computeTradeCommitSlots(
    entry.tradeIdBytes32,
    entry.storageSlotIndex
  );
  const slotU = BigInt(committedSlot);

  const stateRootHi = rootU >> 128n;
  const stateRootLo = rootU & mask128;
  const tradeIdHi = tradeU >> 128n;
  const tradeIdLo = tradeU & mask128;
  const storageSlotHi = slotU >> 128n;
  const storageSlotLo = slotU & mask128;

  const slotHash = await computePoseidonHash([
    BigInt(entry.ethFundShareAddress),
    BigInt(entry.storageSlotIndex),
    storageSlotHi,
    storageSlotLo,
  ]);
  const commitHash = await computePoseidonHash([
    tradeIdHi,
    tradeIdLo,
    entry.commitEpoch,
    entry.committed,
    entry.blockNumber,
  ]);
  const leaf = await computePoseidonHash([
    stateRootHi,
    stateRootLo,
    slotHash,
    commitHash,
  ]);

  return {
    leaf,
    storageSlotHi,
    storageSlotLo,
    stateRootHi,
    stateRootLo,
    tradeIdHi,
    tradeIdLo,
  };
}

/**
 * Builds an exact depth-`levels` binary Poseidon Merkle state tree matching
 * `contracts/circuits/l1_state_inclusion.circom`.
 */
export async function buildL1PoseidonCommitTree(
  entries: L1CommitLeafInput[],
  levels = 8
): Promise<{
  root: bigint;
  rootBytes32: string;
  leaves: bigint[];
  getPath(index: number): { pathElements: bigint[]; pathIndices: number[] };
}> {
  const capacity = 1 << levels;
  if (entries.length === 0 || entries.length > capacity) {
    throw new Error(`Invalid L1 Poseidon tree size: ${entries.length} (max ${capacity})`);
  }

  const computed = await Promise.all(entries.map((e) => computeL1StateInclusionLeaf(e)));
  const leafValues = computed.map((c) => c.leaf);
  const layers: bigint[][] = [
    Array.from({ length: capacity }, (_, i) => leafValues[i] ?? 0n),
  ];

  for (let d = 0; d < levels; d++) {
    const cur = layers[d];
    const next: bigint[] = [];
    for (let i = 0; i < cur.length; i += 2) {
      next.push(await computePoseidonHash([cur[i], cur[i + 1]]));
    }
    layers.push(next);
  }

  const root = layers[levels][0];
  return {
    root,
    rootBytes32: ethers.toBeHex(root, 32),
    leaves: leafValues,
    getPath(index: number) {
      if (index < 0 || index >= entries.length) {
        throw new Error(`Leaf index ${index} out of range`);
      }
      const pathElements: bigint[] = [];
      const pathIndices: number[] = [];
      let idx = index;
      for (let d = 0; d < levels; d++) {
        const isRight = idx & 1;
        const sib = isRight ? idx - 1 : idx + 1;
        pathElements.push(layers[d][sib]);
        pathIndices.push(isRight);
        idx >>= 1;
      }
      return { pathElements, pathIndices };
    },
  };
}

/**
 * Generates a real compiled Circom 2 Groth16 proof (`l1_state_inclusion.circom`)
 * proving Poseidon Merkle inclusion of a committed L1 `TokenizedFundShare` record
 * under `poseidonStateRoot` bound to Ethereum's canonical `stateRoot`.
 */
export async function generateCompiledCircomStateProof(params: {
  entries: L1CommitLeafInput[];
  targetIndex: number;
  workspaceRoot?: string;
}): Promise<{
  a: [bigint, bigint];
  b: [[bigint, bigint], [bigint, bigint]];
  c: [bigint, bigint];
  poseidonStateRoot: bigint;
  poseidonStateRootBytes32: string;
  publicInputs: bigint[];
  calldataBytes: number;
}> {
  const manifest = loadCompiledZkCircuitManifest(params.workspaceRoot);
  const { wasmPath, zkeyPath, rawVk } = getCircuitArtifactPaths(
    manifest.circuits.l1StateInclusion,
    params.workspaceRoot
  );
  const tree = await buildL1PoseidonCommitTree(params.entries, 8);
  const entry = params.entries[params.targetIndex];
  const leafInfo = await computeL1StateInclusionLeaf(entry);
  const { pathElements, pathIndices } = tree.getPath(params.targetIndex);

  const circuitInput = {
    poseidonStateRoot: tree.root.toString(),
    stateRootHi: leafInfo.stateRootHi.toString(),
    stateRootLo: leafInfo.stateRootLo.toString(),
    tradeIdHi: leafInfo.tradeIdHi.toString(),
    tradeIdLo: leafInfo.tradeIdLo.toString(),
    commitEpoch: entry.commitEpoch.toString(),
    committed: entry.committed.toString(),
    ethFundShareAddr: BigInt(entry.ethFundShareAddress).toString(),
    storageSlotIndex: entry.storageSlotIndex.toString(),
    blockNumber: entry.blockNumber.toString(),
    storageSlotHi: leafInfo.storageSlotHi.toString(),
    storageSlotLo: leafInfo.storageSlotLo.toString(),
    pathElements: pathElements.map((x) => x.toString()),
    pathIndices,
  };

  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    circuitInput,
    wasmPath,
    zkeyPath,
    undefined,
    { singleThread: true },
    { singleThread: true }
  );

  const formatted = formatGroth16ProofForEvm(proof);
  return {
    ...formatted,
    poseidonStateRoot: tree.root,
    poseidonStateRootBytes32: tree.rootBytes32,
    publicInputs: publicSignals.map((s) => BigInt(s)),
    calldataBytes: 8 * 32,
  };
}

export async function deriveBeaconSyncCommittee(
  seedPrefix = "ETHEREUM_BEACON_SYNC_COMMITTEE"
): Promise<{
  committeeMemberKeys: bigint[];
  syncCommitteeRoot: bigint;
  syncCommitteeRootBytes32: string;
}> {
  const committeeMemberKeys = Array.from({ length: 8 }, (_, idx) => {
    const h = BigInt(ethers.id(`${seedPrefix}#validator-${idx}`));
    // Mask to 248 bits so every validator key is guaranteed within BN254 Fr
    return h & ((1n << 248n) - 1n);
  });
  const syncCommitteeRoot = await computePoseidonHash(committeeMemberKeys);
  return {
    committeeMemberKeys,
    syncCommitteeRoot,
    syncCommitteeRootBytes32: ethers.toBeHex(syncCommitteeRoot, 32),
  };
}

async function proveBeaconCircuit(
  args: bigint[],
  committeeMemberKeys: bigint[],
  participationBits: number[],
  workspaceRoot?: string
): Promise<{
  a: [bigint, bigint];
  b: [[bigint, bigint], [bigint, bigint]];
  c: [bigint, bigint];
  publicInputs: bigint[];
  calldataBytes: number;
}> {
  const manifest = loadCompiledZkCircuitManifest(workspaceRoot);
  const { wasmPath, zkeyPath, rawVk } = getCircuitArtifactPaths(
    manifest.circuits.beaconFinalityCheckpoint,
    workspaceRoot
  );
  const commRoot = await computePoseidonHash(committeeMemberKeys);
  const msgHash1 = await computePoseidonHash(args.slice(0, 6));
  const attestationBinding = await computePoseidonHash([
    msgHash1,
    args[6],
    args[7],
    commRoot,
  ]);

  const input = {
    arg0: args[0].toString(),
    arg1: args[1].toString(),
    arg2: args[2].toString(),
    arg3: args[3].toString(),
    arg4: args[4].toString(),
    arg5: args[5].toString(),
    arg6: args[6].toString(),
    arg7: args[7].toString(),
    committeeMemberKeys: committeeMemberKeys.map((k) => k.toString()),
    participationBits,
    attestationBinding: attestationBinding.toString(),
  };

  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    input,
    wasmPath,
    zkeyPath,
    undefined,
    { singleThread: true },
    { singleThread: true }
  );

  return {
    ...formatGroth16ProofForEvm(proof),
    publicInputs: publicSignals.map((s) => BigInt(s)),
    calldataBytes: 8 * 32,
  };
}

export async function generateCompiledCircomBeaconProof(params: {
  syncCommitteeRoot: string;
  committeeMemberKeys: bigint[];
  attestedHeadHash: string;
  targetBlockHash: string;
  attestedHeadBlock: bigint;
  targetBlockNumber: bigint;
  participationBits?: number[];
  workspaceRoot?: string;
}) {
  const mask128 = (1n << 128n) - 1n;
  const commU = BigInt(params.syncCommitteeRoot);
  const headU = BigInt(params.attestedHeadHash);
  const targetU = BigInt(params.targetBlockHash);
  const args = [
    commU >> 128n,
    commU & mask128,
    headU >> 128n,
    headU & mask128,
    targetU >> 128n,
    targetU & mask128,
    params.attestedHeadBlock,
    params.targetBlockNumber,
  ];
  return proveBeaconCircuit(
    args,
    params.committeeMemberKeys,
    params.participationBits ?? [1, 1, 1, 1, 1, 1, 1, 0],
    params.workspaceRoot
  );
}

export async function generateCompiledCircomBeaconRotationProof(params: {
  oldCommitteeRoot: string;
  newCommitteeRoot: string;
  oldCommitteeMemberKeys: bigint[];
  oldPeriod: bigint;
  newPeriod: bigint;
  participationBits?: number[];
  workspaceRoot?: string;
}) {
  const mask128 = (1n << 128n) - 1n;
  const oldU = BigInt(params.oldCommitteeRoot);
  const newU = BigInt(params.newCommitteeRoot);
  const args = [
    oldU >> 128n,
    oldU & mask128,
    newU >> 128n,
    newU & mask128,
    params.oldPeriod,
    params.newPeriod,
    0n,
    0n,
  ];
  return proveBeaconCircuit(
    args,
    params.oldCommitteeMemberKeys,
    params.participationBits ?? [1, 1, 1, 1, 1, 1, 1, 0],
    params.workspaceRoot
  );
}
