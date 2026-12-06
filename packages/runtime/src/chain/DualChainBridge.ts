import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import {
  resolveWorkspaceRoot,
  type CryptographicProofBundle,
  type Eip712DomainInfo,
  type EscrowStatus,
  type GasMetricsEntry,
  type HoldReviewOnChainState,
  type IssuerTradeDecision,
  type OnChainReceipt,
  type PolicyId,
  type SettlementChannelMode,
  type SettlementConfig,
  type TradeOrder,
} from "@rwa/shared";
import type { EscrowSettlementTarget } from "../executor/EscrowExecutor.js";
import { FinalityEventMonitor } from "../monitor/FinalityEventMonitor.js";
import { AuditEvidenceStore } from "../audit/AuditEvidenceStore.js";
import {
  EIP712_COMMIT_TYPES,
  EIP712_DECISION_TYPES,
  EIP712_NON_COMMIT_TYPES,
} from "../verifier/EvidenceVerifier.js";
import {
  deriveBeaconSyncCommittee,
  EIP712_POSEIDON_ROOT_TYPES,
  EIP712_STATE_ROOT_TYPES,
  extractEthereumHeaderChain,
  extractEthereumMptCommitProof,
  generateCompiledCircomBeaconProof,
  generateCompiledCircomStateProof,
  loadCompiledZkCircuitManifest,
  type CompiledZkCircuitsManifest,
} from "../verifier/StateProofHelpers.js";

const require = createRequire(import.meta.url);
const {
  createHardhatNetworkProvider,
} = require("hardhat/internal/hardhat-network/provider/provider");
const {
  defaultHardhatNetworkParams,
  defaultHardhatNetworkHdAccountsConfigParams,
} = require("hardhat/internal/core/config/default-config");
const {
  normalizeHardhatNetworkAccountsConfig,
} = require("hardhat/internal/core/providers/util");

interface ArtifactJson {
  abi: ethers.InterfaceAbi;
  bytecode: string;
}

export function loadContractArtifact(
  workspaceRoot: string,
  relPath: string
): ArtifactJson {
  const full = path.join(
    workspaceRoot,
    "contracts",
    "artifacts",
    "contracts",
    relPath
  );
  if (!fs.existsSync(full)) {
    throw new Error(
      `Compiled contract artifact not found at ${full}. Run 'npm run compile --workspace=@rwa/contracts' first.`
    );
  }
  return JSON.parse(fs.readFileSync(full, "utf8")) as ArtifactJson;
}

export function policyIdToMode(policyId: PolicyId): number {
  switch (policyId) {
    case "POLICY_A_ORDER_TIME":
      return 0;
    case "POLICY_B_TRANSFER_RECHECK":
      return 1;
    case "POLICY_C_VERSIONED_EPOCH":
      return 2;
  }
}

export function decisionToCode(decision: IssuerTradeDecision): number {
  switch (decision) {
    case "HOLD_REVIEW":
      return 0;
    case "COMMIT_AUTHORIZED":
      return 1;
    case "ABORT_FINAL":
      return 2;
  }
}

export function tradeIdToBytes32(tradeId: string): string {
  return ethers.id(tradeId);
}

export async function createIndependentEvmProvider(chainId: number) {
  const accounts = normalizeHardhatNetworkAccountsConfig(
    defaultHardhatNetworkHdAccountsConfigParams
  );
  const eip1193 = await createHardhatNetworkProvider(
    {
      chainId,
      networkId: chainId,
      hardfork: defaultHardhatNetworkParams.hardfork,
      blockGasLimit: defaultHardhatNetworkParams.blockGasLimit,
      initialBaseFeePerGas: 1_000_000_000,
      minGasPrice: 0n,
      throwOnTransactionFailures: true,
      throwOnCallFailures: true,
      automine: true,
      intervalMining: 0,
      mempoolOrder: "priority",
      chains: defaultHardhatNetworkParams.chains,
      genesisAccounts: accounts,
      allowUnlimitedContractSize: false,
      allowBlocksWithSameTimestamp: false,
      enableTransientStorage: false,
      enableRip7212: false,
    },
    { enabled: false }
  );
  return {
    eip1193,
    ethersProvider: new ethers.BrowserProvider(eip1193, undefined, {
      cacheTimeout: -1,
    }),
  };
}

export interface DualChainSnapshotState {
  registryEpoch: number;
  buyerEligible: boolean;
  sellerShares: string;
  buyerShares: string;
  buyerUsdc: string;
  escrowUsdc: string;
  sellerUsdc: string;
  escrowState: EscrowStatus;
  holdReview: HoldReviewOnChainState;
}

/**
 * Dual-chain EVM bridge backed by two independent in-process Hardhat EVM chains:
 *   - Ethereum (asset ledger: IssuerAuthorityRegistry + TokenizedFundShare)
 *   - Polygon PoS (escrow ledger: MockUSDC + CrossChainSettlementEscrow with EIP-712 proofs)
 */
export class DualChainBridge implements EscrowSettlementTarget {
  private readonly orderCache = new Map<string, TradeOrder>();
  private readonly gasMetrics: GasMetricsEntry[] = [];
  private readonly committedTradesHistory: Array<{
    tradeIdBytes32: string;
    commitEpoch: bigint;
    blockNumber: bigint;
  }> = [];
  private zkManifest: CompiledZkCircuitsManifest | null = null;
  private zkVerifierContract: ethers.Contract | null = null;
  private l1ProofsConfigured = false;
  public l1LightClient: ethers.Contract | null = null;
  private beaconZkVerifier: ethers.Contract | null = null;
  private beaconCommitteeKeys: bigint[] = [];
  private beaconCommitteeRoot = ethers.ZeroHash;
  private strictLightClientOnly = false;
  private settlementChannelMode: SettlementChannelMode = "AUTO";
  private ethForkGen = 0;
  private polForkGen = 0;

  private constructor(
    public readonly config: SettlementConfig,
    private readonly ethEip1193: any,
    private readonly ethProvider: ethers.BrowserProvider,
    private readonly polEip1193: any,
    private readonly polProvider: ethers.BrowserProvider,
    private readonly registry: ethers.Contract,
    private readonly fundShare: ethers.Contract,
    private readonly usdc: ethers.Contract,
    private readonly escrow: ethers.Contract,
    private readonly ethIssuer: ethers.Signer,
    private readonly ethBuyer: ethers.Signer,
    private readonly ethSeller: ethers.Signer,
    private readonly polBuyer: ethers.Signer,
    private readonly polGuard: ethers.Signer,
    private readonly polRelayer: ethers.Signer,
    private readonly polCustodian: ethers.Signer,
    public readonly issuerAddress: string,
    public readonly checkpointWitnessAddress: string,
    public readonly buyerAddress: string,
    public readonly sellerAddress: string,
    public readonly eip712Domain: Eip712DomainInfo,
    private readonly monitor: FinalityEventMonitor,
    private readonly auditStore: AuditEvidenceStore
  ) {}

  static async create(
    config: SettlementConfig,
    monitor: FinalityEventMonitor,
    auditStore: AuditEvidenceStore,
    workspaceRoot?: string
  ): Promise<DualChainBridge> {
    const root = workspaceRoot ?? resolveWorkspaceRoot();

    const eth = await createIndependentEvmProvider(
      config.routeConfig.assetChain.simulationChainId
    );
    const pol = await createIndependentEvmProvider(
      config.routeConfig.escrowChain.simulationChainId
    );

    const ethIssuer = await eth.ethersProvider.getSigner(0);
    const ethBuyer = await eth.ethersProvider.getSigner(1);
    const ethSeller = await eth.ethersProvider.getSigner(2);

    const polDeployer = await pol.ethersProvider.getSigner(0);
    const polBuyer = await pol.ethersProvider.getSigner(1);
    const polSeller = await pol.ethersProvider.getSigner(2);
    const polGuard = await pol.ethersProvider.getSigner(3);
    const polRelayer = await pol.ethersProvider.getSigner(4);

    const issuerAddr = await ethIssuer.getAddress();
    const buyerAddr = await ethBuyer.getAddress();
    const sellerAddr = await ethSeller.getAddress();
    const guardAddr = await polGuard.getAddress();

    if (
      buyerAddr !== (await polBuyer.getAddress()) ||
      sellerAddr !== (await polSeller.getAddress())
    ) {
      throw new Error("Cross-chain HD account alignment mismatch");
    }

    const regArt = loadContractArtifact(
      root,
      "ethereum/IssuerAuthorityRegistry.sol/IssuerAuthorityRegistry.json"
    );
    const shareArt = loadContractArtifact(
      root,
      "ethereum/TokenizedFundShare.sol/TokenizedFundShare.json"
    );
    const usdcArt = loadContractArtifact(
      root,
      "polygon/MockUSDC.sol/MockUSDC.json"
    );
    const escrowArt = loadContractArtifact(
      root,
      "polygon/CrossChainSettlementEscrow.sol/CrossChainSettlementEscrow.json"
    );

    const RegistryFactory = new ethers.ContractFactory(
      regArt.abi,
      regArt.bytecode,
      ethIssuer
    );
    const registry = (await RegistryFactory.deploy(issuerAddr)) as ethers.Contract;
    await registry.waitForDeployment();

    const ShareFactory = new ethers.ContractFactory(
      shareArt.abi,
      shareArt.bytecode,
      ethIssuer
    );
    const fundShare = (await ShareFactory.deploy(
      config.fundTerms.fundName,
      config.fundTerms.shareSymbol,
      issuerAddr,
      await registry.getAddress()
    )) as ethers.Contract;
    await fundShare.waitForDeployment();

    const UsdcFactory = new ethers.ContractFactory(
      usdcArt.abi,
      usdcArt.bytecode,
      polDeployer
    );
    const usdc = (await UsdcFactory.deploy()) as ethers.Contract;
    await usdc.waitForDeployment();

    const EscrowFactory = new ethers.ContractFactory(
      escrowArt.abi,
      escrowArt.bytecode,
      polDeployer
    );
    const escrow = (await EscrowFactory.deploy(
      await usdc.getAddress(),
      guardAddr
    )) as ethers.Contract;
    await escrow.waitForDeployment();
    await (await escrow.setTrustedSigners(issuerAddr, guardAddr)).wait();
    await (
      await escrow.setCustodianConfig(
        await polDeployer.getAddress(),
        config.routeConfig.messaging.maxHoldReviewWindowBlocks
      )
    ).wait();
    await (
      await escrow.setL1FinalityConfig(
        config.routeConfig.assetChain.finalityDepthBlocks,
        config.routeConfig.escrowChain.finalityDepthBlocks,
        0,
        ethers.ZeroAddress,
        false
      )
    ).wait();

    const initialShares = ethers.parseUnits("1000", config.fundTerms.shareDecimals);
    const initialUsdc = ethers.parseUnits(
      "2000000",
      config.routeConfig.escrowChain.escrowAssetDecimals ?? 6
    );
    await (await fundShare.mint(sellerAddr, initialShares)).wait();
    await (await usdc.mint(buyerAddr, initialUsdc)).wait();
    await (
      await (usdc.connect(polBuyer) as ethers.Contract).approve(
        await escrow.getAddress(),
        initialUsdc
      )
    ).wait();
    await (
      await registry.setEligibility(buyerAddr, true, "Initial KYC approved")
    ).wait();

    monitor.advanceHead("ETHEREUM", await eth.ethersProvider.getBlockNumber());
    monitor.advanceHead("POLYGON_POS", await pol.ethersProvider.getBlockNumber());

    const eip712Domain: Eip712DomainInfo = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: config.routeConfig.escrowChain.simulationChainId,
      verifyingContract: await escrow.getAddress(),
    };

    return new DualChainBridge(
      config,
      eth.eip1193,
      eth.ethersProvider,
      pol.eip1193,
      pol.ethersProvider,
      registry,
      fundShare,
      usdc,
      escrow,
      ethIssuer,
      ethBuyer,
      ethSeller,
      polBuyer,
      polGuard,
      polRelayer,
      polDeployer,
      issuerAddr,
      guardAddr,
      buyerAddr,
      sellerAddr,
      eip712Domain,
      monitor,
      auditStore
    );
  }

  private recordGas(
    chain: "ETHEREUM" | "POLYGON_POS",
    operation: string,
    tradeId: string,
    receipt: { gasUsed: bigint }
  ): void {
    const policyId = this.orderCache.get(tradeId)?.policyId ?? "N/A";
    this.gasMetrics.push({
      chain,
      operation,
      policyId,
      tradeId,
      gasUsed: Number(receipt.gasUsed),
    });
  }

  setSettlementChannelMode(mode: SettlementChannelMode): void {
    this.settlementChannelMode = mode;
  }

  getSettlementChannelMode(): SettlementChannelMode {
    return this.settlementChannelMode;
  }

  getGasMetrics(): GasMetricsEntry[] {
    return [...this.gasMetrics];
  }

  private async signIssuerDecision(
    order: TradeOrder,
    authorityEpoch: number,
    decision: IssuerTradeDecision
  ): Promise<string> {
    return this.ethIssuer.signTypedData(
      this.eip712Domain,
      EIP712_DECISION_TYPES,
      {
        tradeId: tradeIdToBytes32(order.tradeId),
        buyer: order.buyer,
        seller: order.seller,
        usdcAmount: BigInt(order.usdcAmount),
        authorityEpoch: BigInt(authorityEpoch),
        decision: decisionToCode(decision),
      }
    );
  }

  private async signCommitAttestation(
    tradeId: string,
    commitEpoch: number,
    commitBlock: number,
    commitBlockHash: string
  ): Promise<string> {
    return this.polGuard.signTypedData(
      this.eip712Domain,
      EIP712_COMMIT_TYPES,
      {
        tradeId: tradeIdToBytes32(tradeId),
        commitEpoch: BigInt(commitEpoch),
        commitBlock: BigInt(commitBlock),
        commitBlockHash,
      }
    );
  }

  private async signNonCommitAttestation(
    tradeId: string,
    checkedBlock: number,
    checkedBlockHash: string
  ): Promise<string> {
    return this.polGuard.signTypedData(
      this.eip712Domain,
      EIP712_NON_COMMIT_TYPES,
      {
        tradeId: tradeIdToBytes32(tradeId),
        checkedBlock: BigInt(checkedBlock),
        checkedBlockHash,
        committed: false,
      }
    );
  }

  private async takeChainSnapshot(
    chain: "ETHEREUM" | "POLYGON_POS"
  ): Promise<{ snapshotId: string; blockNumber: number }> {
    const eip1193 = chain === "ETHEREUM" ? this.ethEip1193 : this.polEip1193;
    const provider = chain === "ETHEREUM" ? this.ethProvider : this.polProvider;
    const snapshotId = (await eip1193.request({
      method: "evm_snapshot",
    })) as string;
    const blockNumber = await provider.getBlockNumber();
    return { snapshotId, blockNumber };
  }

  private async revertChainSnapshot(
    chain: "ETHEREUM" | "POLYGON_POS",
    snapshotId: string,
    canonicalBlock: number,
    tradeIdForAudit: string
  ): Promise<void> {
    const eip1193 = chain === "ETHEREUM" ? this.ethEip1193 : this.polEip1193;
    const reverted = (await eip1193.request({
      method: "evm_revert",
      params: [snapshotId],
    })) as boolean;
    if (!reverted) {
      throw new Error(`Failed to revert ${chain} EVM snapshot ${snapshotId}`);
    }
    if (chain === "ETHEREUM") {
      this.ethForkGen += 1;
      for (let idx = this.committedTradesHistory.length - 1; idx >= 0; idx--) {
        if (Number(this.committedTradesHistory[idx].blockNumber) > canonicalBlock) {
          this.committedTradesHistory.splice(idx, 1);
        }
      }
    } else {
      this.polForkGen += 1;
    }
    const rolledBack = this.monitor.handleChainReorg(chain, canonicalBlock);
    const currentEpoch = Number(await this.registry.authorityEpoch());
    this.auditStore.recordReorgRollback(tradeIdForAudit, currentEpoch, {
      chain,
      canonicalAncestorBlock: canonicalBlock,
      rolledBackEventIds: rolledBack.map((e) => e.eventId),
    });
  }

  async takeEthereumSnapshot(): Promise<{ snapshotId: string; blockNumber: number }> {
    return this.takeChainSnapshot("ETHEREUM");
  }

  async revertEthereumSnapshot(
    snapshotId: string,
    canonicalBlock: number,
    tradeIdForAudit: string
  ): Promise<void> {
    return this.revertChainSnapshot("ETHEREUM", snapshotId, canonicalBlock, tradeIdForAudit);
  }

  async takePolygonSnapshot(): Promise<{ snapshotId: string; blockNumber: number }> {
    return this.takeChainSnapshot("POLYGON_POS");
  }

  async revertPolygonSnapshot(
    snapshotId: string,
    canonicalBlock: number,
    tradeIdForAudit: string
  ): Promise<void> {
    return this.revertChainSnapshot("POLYGON_POS", snapshotId, canonicalBlock, tradeIdForAudit);
  }

  async mineBlocks(ethBlocks: number, polBlocks: number): Promise<void> {
    if (ethBlocks > 0) {
      await this.ethEip1193.request({
        method: "hardhat_mine",
        params: ["0x" + ethBlocks.toString(16)],
      });
      const ethHex = (await this.ethEip1193.request({
        method: "eth_blockNumber",
      })) as string;
      this.monitor.advanceHead("ETHEREUM", Number.parseInt(ethHex, 16));
    }
    if (polBlocks > 0) {
      await this.polEip1193.request({
        method: "hardhat_mine",
        params: ["0x" + polBlocks.toString(16)],
      });
      const polHex = (await this.polEip1193.request({
        method: "eth_blockNumber",
      })) as string;
      this.monitor.advanceHead("POLYGON_POS", Number.parseInt(polHex, 16));
    }
  }

  async setDefaultOrderExpiryBlocks(expiryBlocks: number): Promise<void> {
    await (
      await (this.registry.connect(this.ethIssuer) as ethers.Contract).setDefaultOrderExpiryBlocks(
        BigInt(expiryBlocks)
      )
    ).wait();
  }

  async authorizeOrder(
    order: TradeOrder,
    options?: { expiryDelayBlocks?: number }
  ): Promise<{
    orderEpoch: number;
    txHash: string;
    blockNumber: number;
  }> {
    this.orderCache.set(order.tradeId, { ...order });
    const bytesId = tradeIdToBytes32(order.tradeId);
    const regConn = this.registry.connect(this.ethIssuer) as ethers.Contract;
    const tx =
      options?.expiryDelayBlocks && options.expiryDelayBlocks > 0
        ? await regConn.authorizeOrderWithExpiry(
            bytesId,
            order.buyer,
            order.seller,
            BigInt(order.shareAmount),
            BigInt(order.usdcAmount),
            policyIdToMode(order.policyId),
            BigInt(options.expiryDelayBlocks)
          )
        : await regConn.authorizeOrder(
            bytesId,
            order.buyer,
            order.seller,
            BigInt(order.shareAmount),
            BigInt(order.usdcAmount),
            policyIdToMode(order.policyId)
          );
    const receipt = await tx.wait();
    this.recordGas("ETHEREUM", "authorizeOrder", order.tradeId, receipt);

    const block = await this.ethProvider.getBlock(receipt.blockNumber);
    const epoch = Number(await this.registry.authorityEpoch());
    const authRecord = await this.registry.getOrderAuthorization(bytesId);

    this.monitor.observeEvent({
      eventId: `eth-order-${order.tradeId}-${receipt.hash}`,
      origin: "ISSUER_REGISTRY",
      eventType: "ORDER_AUTHORIZED",
      tradeId: order.tradeId,
      authorityEpoch: Number(authRecord.orderEpoch),
      blockNumber: receipt.blockNumber,
      blockHash: block?.hash ?? receipt.blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: {
        eligibleAtOrder: Boolean(authRecord.eligibleAtOrder),
        policyId: order.policyId,
      },
      timestampIso: new Date().toISOString(),
    });

    const initialDecision: IssuerTradeDecision = authRecord.eligibleAtOrder
      ? "COMMIT_AUTHORIZED"
      : "ABORT_FINAL";
    const issuerSig = await this.signIssuerDecision(
      order,
      Number(authRecord.orderEpoch),
      initialDecision
    );
    const blockHash = block?.hash ?? receipt.blockHash;
    let nonCommitAttestationSig: string | undefined;
    if (initialDecision === "ABORT_FINAL") {
      const commitRec = await this.fundShare.getTradeCommit(bytesId);
      if (!commitRec.committed) {
        nonCommitAttestationSig = await this.signNonCommitAttestation(
          order.tradeId,
          receipt.blockNumber,
          blockHash
        );
      }
    }
    this.monitor.observeEvent({
      eventId: `eth-dec-${order.tradeId}-init-${Number(authRecord.orderEpoch)}`,
      origin: "ISSUER_REGISTRY",
      eventType: "ISSUER_DECISION_RECORDED",
      tradeId: order.tradeId,
      authorityEpoch: Number(authRecord.orderEpoch),
      blockNumber: receipt.blockNumber,
      blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: {
        decision: initialDecision,
        issuerSig,
        nonCommitAttestationSig,
        checkedBlock: nonCommitAttestationSig ? receipt.blockNumber : undefined,
        checkedBlockHash: nonCommitAttestationSig ? blockHash : undefined,
        eip712Domain: this.eip712Domain,
      },
      timestampIso: new Date().toISOString(),
    });

    return {
      orderEpoch: epoch,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
    };
  }

  async fundEscrow(order: TradeOrder): Promise<{
    txHash: string;
    blockNumber: number;
  }> {
    return this.fundEscrowAsBuyer(order, this.polBuyer);
  }

  async executeShareTransfer(
    tradeId: string,
    opts?: { deferMonitorDelivery?: boolean }
  ): Promise<{
    commitEpoch: number;
    txHash: string;
    blockNumber: number;
    blockHash: string;
    deliverCommitEvent: () => void;
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    const tx = await (
      this.fundShare.connect(this.ethSeller) as ethers.Contract
    ).executeTradeTransfer(bytesId);
    const receipt = await tx.wait();
    this.recordGas("ETHEREUM", "executeTradeTransfer", tradeId, receipt);
    const block = await this.ethProvider.getBlock(receipt.blockNumber);
    const commitRec = await this.fundShare.getTradeCommit(bytesId);
    const commitEpoch = Number(commitRec.commitEpoch);
    if (!this.committedTradesHistory.some((c) => c.tradeIdBytes32 === bytesId)) {
      this.committedTradesHistory.push({
        tradeIdBytes32: bytesId,
        commitEpoch: BigInt(commitEpoch),
        blockNumber: BigInt(receipt.blockNumber),
      });
    }
    const blockHash = block?.hash ?? receipt.blockHash;
    const commitAttestationSig = await this.signCommitAttestation(
      tradeId,
      commitEpoch,
      receipt.blockNumber,
      blockHash
    );

    const forkSuffix = this.ethForkGen > 0 ? `-f${this.ethForkGen}` : "";
    const deliverCommitEvent = () => {
      this.monitor.observeEvent({
        eventId: `eth-share-${tradeId}-${receipt.hash}${forkSuffix}`,
        origin: "ETHEREUM",
        eventType: "SHARE_TRANSFER_COMMITTED",
        tradeId,
        authorityEpoch: commitEpoch,
        blockNumber: receipt.blockNumber,
        blockHash,
        parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
        payload: {
          shareAmount: commitRec.amount.toString(),
          buyer: commitRec.buyer,
          seller: commitRec.seller,
          commitAttestationSig,
          eip712Domain: this.eip712Domain,
        },
        timestampIso: new Date().toISOString(),
      });
    };

    if (!opts?.deferMonitorDelivery) {
      deliverCommitEvent();
    }

    return {
      commitEpoch,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      blockHash,
      deliverCommitEvent,
    };
  }

  /**
   * Simulates an authentic same-block Ethereum L1 mempool priority-fee race where
   * an already-signed `executeTradeTransfer` waits in the mempool at low priority fee
   * while `setEligibility(false)` (plus `ABORT_FINAL` under Policy C) wins higher priority
   * inside the same mined Ethereum block.
   */
  async executeL1MempoolRevocationRace(
    tradeId: string,
    policyId: PolicyId,
    reason = "Mempool front-run revocation"
  ): Promise<{
    transferCommitted: boolean;
    commitEpoch: number | null;
    transferBlockNumber: number;
    revokeTxIndex: number;
    transferTxIndex: number;
    newAuthorityEpoch: number;
  }> {
    const order = this.orderCache.get(tradeId);
    const bytesId = tradeIdToBytes32(tradeId);
    const latestBlock = await this.ethProvider.getBlock("latest");
    const baseFee = latestBlock?.baseFeePerGas ?? ethers.parseUnits("1", "gwei");
    const lowTip = ethers.parseUnits("1", "gwei");
    const lowMax = baseFee * 2n + ethers.parseUnits("10", "gwei");
    const highTip = ethers.parseUnits("25", "gwei");
    const highMax = baseFee * 2n + ethers.parseUnits("50", "gwei");

    await this.ethEip1193.request({ method: "evm_setAutomine", params: [false] });
    let revokeTxHash = "";
    let decisionTxHash: string | null = null;
    let transferTxHash = "";
    try {
      const sellerAddr = await this.ethSeller.getAddress();
      const issuerAddr = await this.ethIssuer.getAddress();
      const sellerNonce = await this.ethProvider.getTransactionCount(sellerAddr, "pending");
      const issuerNonce = await this.ethProvider.getTransactionCount(issuerAddr, "pending");

      const transferTx = await (
        this.fundShare.connect(this.ethSeller) as ethers.Contract
      ).executeTradeTransfer(bytesId, {
        nonce: sellerNonce,
        maxPriorityFeePerGas: lowTip,
        maxFeePerGas: lowMax,
        gasLimit: 500_000n,
      });
      transferTxHash = transferTx.hash;

      const revokeTx = await (
        this.registry.connect(this.ethIssuer) as ethers.Contract
      ).setEligibility(this.buyerAddress, false, reason, {
        nonce: issuerNonce,
        maxPriorityFeePerGas: highTip,
        maxFeePerGas: highMax,
        gasLimit: 300_000n,
      });
      revokeTxHash = revokeTx.hash;

      if (policyId === "POLICY_C_VERSIONED_EPOCH") {
        const decTx = await (
          this.registry.connect(this.ethIssuer) as ethers.Contract
        ).recordTradeDecision(bytesId, decisionToCode("ABORT_FINAL"), `${reason} (ABORT_FINAL)`, {
          nonce: issuerNonce + 1,
          maxPriorityFeePerGas: highTip,
          maxFeePerGas: highMax,
          gasLimit: 300_000n,
        });
        decisionTxHash = decTx.hash;
      }

      await this.ethEip1193.request({ method: "evm_mine", params: [] });
    } finally {
      await this.ethEip1193.request({ method: "evm_setAutomine", params: [true] });
    }

    const revokeRcpt = await this.ethProvider.getTransactionReceipt(revokeTxHash);
    const transferRcpt = await this.ethProvider.getTransactionReceipt(transferTxHash);
    const decisionRcpt = decisionTxHash
      ? await this.ethProvider.getTransactionReceipt(decisionTxHash)
      : null;
    if (!revokeRcpt || !transferRcpt) {
      throw new Error(`Missing mempool race receipt for trade ${tradeId}`);
    }

    this.recordGas("ETHEREUM", "setEligibility", tradeId, revokeRcpt);
    if (decisionRcpt) {
      this.recordGas("ETHEREUM", "recordTradeDecision:ABORT_FINAL", tradeId, decisionRcpt);
    }
    this.recordGas("ETHEREUM", "executeTradeTransfer", tradeId, transferRcpt);

    const block = await this.ethProvider.getBlock(revokeRcpt.blockNumber);
    const blockHash = block?.hash ?? revokeRcpt.blockHash;
    const parentHash = block?.parentHash ?? ethers.ZeroHash;
    const newAuthorityEpoch = Number(await this.registry.authorityEpoch());

    // Observe the revocation (epoch after setEligibility = newAuthorityEpoch - (decisionRcpt ? 1 : 0))
    const revokeEpoch = decisionRcpt ? newAuthorityEpoch - 1 : newAuthorityEpoch;
    this.monitor.observeEvent({
      eventId: `eth-mempool-revoke-${tradeId}-${revokeEpoch}`,
      origin: "ISSUER_REGISTRY",
      eventType: "BUYER_ELIGIBILITY_REVOKED",
      tradeId,
      authorityEpoch: revokeEpoch,
      blockNumber: revokeRcpt.blockNumber,
      blockHash,
      parentBlockHash: parentHash,
      payload: { eligible: false, reason },
      timestampIso: new Date().toISOString(),
    });

    const transferCommitted = transferRcpt.status === 1;
    let commitEpoch: number | null = null;

    if (transferCommitted) {
      const commitRec = await this.fundShare.getTradeCommit(bytesId);
      commitEpoch = Number(commitRec.commitEpoch);
      const sig = await this.signCommitAttestation(
        tradeId,
        commitEpoch,
        transferRcpt.blockNumber,
        blockHash
      );
      this.monitor.observeEvent({
        eventId: `eth-mempool-share-${tradeId}-${transferRcpt.hash}`,
        origin: "ETHEREUM",
        eventType: "SHARE_TRANSFER_COMMITTED",
        tradeId,
        authorityEpoch: commitEpoch,
        blockNumber: transferRcpt.blockNumber,
        blockHash,
        parentBlockHash: parentHash,
        payload: {
          shareAmount: commitRec.amount.toString(),
          buyer: commitRec.buyer,
          seller: commitRec.seller,
          commitAttestationSig: sig,
          eip712Domain: this.eip712Domain,
        },
        timestampIso: new Date().toISOString(),
      });
    }

    if (decisionRcpt && order) {
      const issuerSig = await this.signIssuerDecision(order, newAuthorityEpoch, "ABORT_FINAL");
      const nonCommitAttestationSig = !transferCommitted
        ? await this.signNonCommitAttestation(tradeId, decisionRcpt.blockNumber, blockHash)
        : undefined;
      this.monitor.observeEvent({
        eventId: `eth-mempool-dec-${tradeId}-${newAuthorityEpoch}-ABORT_FINAL`,
        origin: "ISSUER_REGISTRY",
        eventType: "ISSUER_DECISION_RECORDED",
        tradeId,
        authorityEpoch: newAuthorityEpoch,
        blockNumber: decisionRcpt.blockNumber,
        blockHash,
        parentBlockHash: parentHash,
        payload: {
          decision: "ABORT_FINAL",
          reason,
          issuerSig,
          nonCommitAttestationSig,
          checkedBlock: nonCommitAttestationSig ? decisionRcpt.blockNumber : undefined,
          checkedBlockHash: nonCommitAttestationSig ? blockHash : undefined,
          eip712Domain: this.eip712Domain,
        },
        timestampIso: new Date().toISOString(),
      });
    }

    return {
      transferCommitted,
      commitEpoch,
      transferBlockNumber: transferRcpt.blockNumber,
      revokeTxIndex: revokeRcpt.index,
      transferTxIndex: transferRcpt.index,
      newAuthorityEpoch,
    };
  }

  async setBuyerEligibility(
    tradeId: string,
    eligible: boolean,
    reason: string
  ): Promise<{ newEpoch: number; blockNumber: number }> {
    const tx = await (
      this.registry.connect(this.ethIssuer) as ethers.Contract
    ).setEligibility(this.buyerAddress, eligible, reason);
    const receipt = await tx.wait();
    this.recordGas("ETHEREUM", "setEligibility", tradeId, receipt);
    const block = await this.ethProvider.getBlock(receipt.blockNumber);
    const newEpoch = Number(await this.registry.authorityEpoch());

    const forkSuffix = this.ethForkGen > 0 ? `-f${this.ethForkGen}` : "";
    this.monitor.observeEvent({
      eventId: `eth-elig-${tradeId}-${newEpoch}-${eligible}${forkSuffix}`,
      origin: "ISSUER_REGISTRY",
      eventType: eligible
        ? "BUYER_ELIGIBILITY_RESTORED"
        : "BUYER_ELIGIBILITY_REVOKED",
      tradeId,
      authorityEpoch: newEpoch,
      blockNumber: receipt.blockNumber,
      blockHash: block?.hash ?? receipt.blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: { eligible, reason },
      timestampIso: new Date().toISOString(),
    });

    return { newEpoch, blockNumber: receipt.blockNumber };
  }

  async setSellerFrozen(
    tradeId: string,
    frozen: boolean,
    reason: string
  ): Promise<{ newEpoch: number; blockNumber: number }> {
    const tx = await (
      this.registry.connect(this.ethIssuer) as ethers.Contract
    ).setAccountFrozen(this.sellerAddress, frozen, reason);
    const receipt = await tx.wait();
    this.recordGas("ETHEREUM", "setAccountFrozen", tradeId, receipt);
    const block = await this.ethProvider.getBlock(receipt.blockNumber);
    const newEpoch = Number(await this.registry.authorityEpoch());

    const forkSuffix = this.ethForkGen > 0 ? `-f${this.ethForkGen}` : "";
    this.monitor.observeEvent({
      eventId: `eth-seller-freeze-${tradeId}-${newEpoch}-${frozen}${forkSuffix}`,
      origin: "ISSUER_REGISTRY",
      eventType: frozen ? "SELLER_FROZEN" : "SELLER_UNFROZEN",
      tradeId,
      authorityEpoch: newEpoch,
      blockNumber: receipt.blockNumber,
      blockHash: block?.hash ?? receipt.blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: { frozen, reason },
      timestampIso: new Date().toISOString(),
    });

    return { newEpoch, blockNumber: receipt.blockNumber };
  }

  async recordTradeDecision(
    tradeId: string,
    decision: IssuerTradeDecision,
    reason: string
  ): Promise<{ newEpoch: number; blockNumber: number }> {
    const bytesId = tradeIdToBytes32(tradeId);
    const tx = await (
      this.registry.connect(this.ethIssuer) as ethers.Contract
    ).recordTradeDecision(bytesId, decisionToCode(decision), reason);
    const receipt = await tx.wait();
    this.recordGas("ETHEREUM", `recordTradeDecision:${decision}`, tradeId, receipt);
    const block = await this.ethProvider.getBlock(receipt.blockNumber);
    const newEpoch = Number(await this.registry.authorityEpoch());

    const order = this.orderCache.get(tradeId);
    const issuerSig = order
      ? await this.signIssuerDecision(order, newEpoch, decision)
      : undefined;
    const blockHash = block?.hash ?? receipt.blockHash;
    let nonCommitAttestationSig: string | undefined;
    if (decision === "ABORT_FINAL") {
      const commitRec = await this.fundShare.getTradeCommit(bytesId);
      if (!commitRec.committed) {
        nonCommitAttestationSig = await this.signNonCommitAttestation(
          tradeId,
          receipt.blockNumber,
          blockHash
        );
      }
    }

    const forkSuffix = this.ethForkGen > 0 ? `-f${this.ethForkGen}` : "";
    this.monitor.observeEvent({
      eventId: `eth-dec-${tradeId}-${newEpoch}-${decision}${forkSuffix}`,
      origin: "ISSUER_REGISTRY",
      eventType: "ISSUER_DECISION_RECORDED",
      tradeId,
      authorityEpoch: newEpoch,
      blockNumber: receipt.blockNumber,
      blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: {
        decision,
        reason,
        issuerSig,
        nonCommitAttestationSig,
        checkedBlock: nonCommitAttestationSig ? receipt.blockNumber : undefined,
        checkedBlockHash: nonCommitAttestationSig ? blockHash : undefined,
        eip712Domain: this.eip712Domain,
      },
      timestampIso: new Date().toISOString(),
    });

    return { newEpoch, blockNumber: receipt.blockNumber };
  }

  /**
   * Injects an adversarially forged EIP-712 commit attestation signed by an unauthorized key
   * to test runtime Byzantine relayer rejection (S5).
   */
  async injectForgedCommitMessage(tradeId: string, authorityEpoch: number): Promise<void> {
    const fakeSigner = ethers.Wallet.createRandom();
    const fakeBlock = this.monitor.getChainHeads().ETHEREUM + 1;
    const fakeBlockHash = ethers.id(`forged-block-${tradeId}-${fakeBlock}`);
    const forgedSig = await fakeSigner.signTypedData(
      this.eip712Domain,
      EIP712_COMMIT_TYPES,
      {
        tradeId: tradeIdToBytes32(tradeId),
        commitEpoch: BigInt(authorityEpoch),
        commitBlock: BigInt(fakeBlock),
        commitBlockHash: fakeBlockHash,
      }
    );

    this.monitor.observeEvent({
      eventId: `forged-share-${tradeId}-${Date.now()}`,
      origin: "ETHEREUM",
      eventType: "SHARE_TRANSFER_COMMITTED",
      tradeId,
      authorityEpoch,
      blockNumber: fakeBlock,
      blockHash: fakeBlockHash,
      parentBlockHash: ethers.ZeroHash,
      payload: {
        commitAttestationSig: forgedSig,
        eip712Domain: this.eip712Domain,
      },
      timestampIso: new Date().toISOString(),
    });
  }

  async paySeller(
    tradeId: string,
    authorityEpoch: number,
    evidenceHash: string,
    proof?: CryptographicProofBundle
  ): Promise<OnChainReceipt> {
    const bytesId = tradeIdToBytes32(tradeId);
    const order = this.orderCache.get(tradeId);
    let receipt: any;

    const allowProof = this.settlementChannelMode !== "GUARD_ONLY";
    const payDecisionSig =
      proof?.commitAuthorizedSig ??
      (proof?.issuerDecision === "COMMIT_AUTHORIZED" ? proof?.issuerDecisionSig : undefined);
    const payDecisionEpoch = proof?.commitAuthorizedEpoch ?? proof?.issuerDecisionEpoch;
    const hasPayProof =
      order?.policyId === "POLICY_C_VERSIONED_EPOCH" &&
      Boolean(
        payDecisionSig &&
          proof?.commitAttestationSig &&
          proof?.commitEpoch !== undefined &&
          proof?.commitBlock !== undefined &&
          proof?.commitBlockHash &&
          payDecisionEpoch !== undefined
      );

    if (this.settlementChannelMode === "PROOF_REQUIRED" && !hasPayProof) {
      throw new Error(
        `PROOF_REQUIRED mode requires Policy C commit proof bundle for trade ${tradeId}`
      );
    }

    if (allowProof && hasPayProof && proof && payDecisionSig && payDecisionEpoch !== undefined) {
      await this.ensureL1BlockFinalizedOnEscrow(proof.commitBlock!, tradeId);
      // Permissionless proof-based settlement verified on-chain via EIP-712 + on-chain K_ETH lag!
      const tx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).paySellerWithProof(
        bytesId,
        BigInt(payDecisionEpoch),
        BigInt(proof.commitEpoch!),
        BigInt(proof.commitBlock!),
        proof.commitBlockHash!,
        evidenceHash,
        payDecisionSig,
        proof.commitAttestationSig!
      );
      receipt = await tx.wait();
      this.recordGas("POLYGON_POS", "paySellerWithProof", tradeId, receipt);
    } else {
      const tx = await (
        this.escrow.connect(this.polGuard) as ethers.Contract
      ).paySeller(bytesId, BigInt(authorityEpoch), evidenceHash);
      receipt = await tx.wait();
      this.recordGas("POLYGON_POS", "paySeller", tradeId, receipt);
    }

    const onChain = await this.escrow.getReceipt(bytesId);
    return {
      receiptId: `rcpt-${tradeId}-PAID`,
      tradeId,
      outcome: "PAID",
      recipient: onChain.recipient,
      usdcAmount: onChain.amount.toString(),
      authorityEpoch: Number(onChain.authorityEpoch),
      evidenceHash: onChain.evidenceHash,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      finalized: true,
      emittedAtIso: new Date().toISOString(),
    };
  }

  async refundBuyer(
    tradeId: string,
    authorityEpoch: number,
    evidenceHash: string,
    proof?: CryptographicProofBundle
  ): Promise<OnChainReceipt> {
    const bytesId = tradeIdToBytes32(tradeId);
    const order = this.orderCache.get(tradeId);
    let receipt: any;

    const allowProof = this.settlementChannelMode !== "GUARD_ONLY";
    const abortDecisionSig =
      proof?.abortFinalSig ??
      (proof?.issuerDecision === "ABORT_FINAL" ? proof?.issuerDecisionSig : undefined);
    const abortDecisionEpoch = proof?.abortFinalEpoch ?? proof?.issuerDecisionEpoch;
    const hasRefundProof =
      order?.policyId === "POLICY_C_VERSIONED_EPOCH" &&
      Boolean(
        abortDecisionSig &&
          abortDecisionEpoch !== undefined &&
          proof?.nonCommitAttestationSig &&
          proof?.checkedBlock !== undefined &&
          proof?.checkedBlockHash
      );

    if (this.settlementChannelMode === "PROOF_REQUIRED" && !hasRefundProof) {
      throw new Error(
        `PROOF_REQUIRED mode requires Policy C non-commit refund proof bundle for trade ${tradeId}`
      );
    }

    if (allowProof && hasRefundProof && proof && abortDecisionSig && abortDecisionEpoch !== undefined) {
      await this.ensureL1BlockFinalizedOnEscrow(proof.checkedBlock!, tradeId);
      const tx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).refundBuyerWithProof(
        bytesId,
        BigInt(abortDecisionEpoch),
        BigInt(proof.checkedBlock!),
        proof.checkedBlockHash!,
        evidenceHash,
        abortDecisionSig,
        proof.nonCommitAttestationSig!
      );
      receipt = await tx.wait();
      this.recordGas("POLYGON_POS", "refundBuyerWithProof", tradeId, receipt);
    } else {
      const tx = await (
        this.escrow.connect(this.polGuard) as ethers.Contract
      ).refundBuyer(bytesId, BigInt(authorityEpoch), evidenceHash);
      receipt = await tx.wait();
      this.recordGas("POLYGON_POS", "refundBuyer", tradeId, receipt);
    }

    const onChain = await this.escrow.getReceipt(bytesId);
    return {
      receiptId: `rcpt-${tradeId}-REFUNDED`,
      tradeId,
      outcome: "REFUNDED",
      recipient: onChain.recipient,
      usdcAmount: onChain.amount.toString(),
      authorityEpoch: Number(onChain.authorityEpoch),
      evidenceHash: onChain.evidenceHash,
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      finalized: true,
      emittedAtIso: new Date().toISOString(),
    };
  }

  async recordHoldReview(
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
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    const pos = await this.escrow.getEscrow(bytesId);
    if (Number(pos.state) !== 1) {
      return { recorded: false, viaProof: false };
    }

    const order = this.orderCache.get(tradeId);
    const ruleIdHash = ethers.id(ruleId);
    const existingHold = await this.escrow.getHoldReview(bytesId);

    // Prefer permissionless EIP-712 proof checkpoint when allowed and issuer explicitly signed HOLD_REVIEW
    if (
      this.settlementChannelMode !== "GUARD_ONLY" &&
      order?.policyId === "POLICY_C_VERSIONED_EPOCH" &&
      proof?.issuerDecision === "HOLD_REVIEW" &&
      proof?.issuerDecisionSig &&
      proof?.issuerDecisionEpoch !== undefined &&
      BigInt(proof.issuerDecisionEpoch) >= pos.orderEpoch &&
      BigInt(proof.issuerDecisionEpoch) >= existingHold.holdEpoch
    ) {
      if (
        existingHold.active &&
        existingHold.holdEpoch === BigInt(proof.issuerDecisionEpoch) &&
        existingHold.ruleIdHash === ruleIdHash &&
        existingHold.evidenceHash === evidenceHash
      ) {
        return { recorded: true, viaProof: true };
      }
      const tx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).recordHoldReviewWithProof(
        bytesId,
        BigInt(proof.issuerDecisionEpoch),
        ruleIdHash,
        evidenceHash,
        proof.issuerDecisionSig
      );
      const rcpt = await tx.wait();
      this.recordGas("POLYGON_POS", "recordHoldReviewWithProof", tradeId, rcpt);
      return {
        recorded: true,
        txHash: rcpt.hash,
        blockNumber: rcpt.blockNumber,
        viaProof: true,
      };
    }

    const effectiveEpoch = Math.max(
      authorityEpoch,
      Number(pos.orderEpoch),
      Number(existingHold.holdEpoch)
    );
    if (
      existingHold.active &&
      existingHold.holdEpoch === BigInt(effectiveEpoch) &&
      existingHold.ruleIdHash === ruleIdHash &&
      existingHold.evidenceHash === evidenceHash
    ) {
      return { recorded: true, viaProof: false };
    }

    const tx = await (
      this.escrow.connect(this.polGuard) as ethers.Contract
    ).recordHoldReview(bytesId, BigInt(effectiveEpoch), ruleIdHash, evidenceHash);
    const rcpt = await tx.wait();
    this.recordGas("POLYGON_POS", "recordHoldReview", tradeId, rcpt);
    return {
      recorded: true,
      txHash: rcpt.hash,
      blockNumber: rcpt.blockNumber,
      viaProof: false,
    };
  }

  async getAvailableSellerShares(): Promise<string> {
    const avail = await this.fundShare.availableBalanceOf(this.sellerAddress);
    return ethers.formatUnits(avail, this.config.fundTerms.shareDecimals);
  }

  async reserveSharesForTrade(tradeId: string): Promise<number> {
    const bytesId = tradeIdToBytes32(tradeId);
    const tx = await (
      this.fundShare.connect(this.ethSeller) as ethers.Contract
    ).reserveSharesForTrade(bytesId);
    const rcpt = await tx.wait();
    this.recordGas("ETHEREUM", "reserveSharesForTrade", tradeId, rcpt);
    return Number(rcpt.gasUsed);
  }

  async releaseTradeReservation(tradeId: string): Promise<number> {
    const bytesId = tradeIdToBytes32(tradeId);
    const tx = await (
      this.fundShare.connect(this.ethSeller) as ethers.Contract
    ).releaseTradeReservation(bytesId);
    const rcpt = await tx.wait();
    this.recordGas("ETHEREUM", "releaseTradeReservation", tradeId, rcpt);
    return Number(rcpt.gasUsed);
  }

  async setupAdditionalBuyer(accountIndex: number): Promise<{
    address: string;
    polSigner: ethers.Signer;
  }> {
    const polSigner = await this.polProvider.getSigner(accountIndex);
    const address = await polSigner.getAddress();
    const usdcAmt = ethers.parseUnits(
      "500000",
      this.config.routeConfig.escrowChain.escrowAssetDecimals ?? 6
    );
    await (await this.usdc.mint(address, usdcAmt)).wait();
    await (
      await (this.usdc.connect(polSigner) as ethers.Contract).approve(
        await this.escrow.getAddress(),
        usdcAmt
      )
    ).wait();
    await (
      await (this.registry.connect(this.ethIssuer) as ethers.Contract).setEligibility(
        address,
        true,
        `Buyer #${accountIndex} KYC approved`
      )
    ).wait();
    return { address, polSigner };
  }

  async fundEscrowAsBuyer(
    order: TradeOrder,
    buyerSigner: ethers.Signer
  ): Promise<{ txHash: string; blockNumber: number }> {
    this.orderCache.set(order.tradeId, { ...order });
    const bytesId = tradeIdToBytes32(order.tradeId);
    const tx = await (
      this.escrow.connect(buyerSigner) as ethers.Contract
    ).fundEscrow(
      bytesId,
      order.seller,
      BigInt(order.usdcAmount),
      policyIdToMode(order.policyId),
      BigInt(order.orderEpoch)
    );
    const receipt = await tx.wait();
    this.recordGas("POLYGON_POS", "fundEscrow", order.tradeId, receipt);
    const block = await this.polProvider.getBlock(receipt.blockNumber);

    const forkSuffix = this.polForkGen > 0 ? `-f${this.polForkGen}` : "";
    this.monitor.observeEvent({
      eventId: `pol-fund-${order.tradeId}-${receipt.hash}${forkSuffix}`,
      origin: "POLYGON_POS",
      eventType: "ESCROW_FUNDED",
      tradeId: order.tradeId,
      authorityEpoch: order.orderEpoch,
      blockNumber: receipt.blockNumber,
      blockHash: block?.hash ?? receipt.blockHash,
      parentBlockHash: block?.parentHash ?? ethers.ZeroHash,
      payload: {
        usdcAmount: order.usdcAmount,
      },
      timestampIso: new Date().toISOString(),
    });

    return { txHash: receipt.hash, blockNumber: receipt.blockNumber };
  }

  /**
   * Escalates an unresolved HOLD after `maxHoldReviewWindowBlocks` and executes
   * Witness-Quorum Custodian Recovery (`PAID` if Ethereum committed, `REFUNDED` if non-committed).
   */
  async escalateAndRecoverHold(tradeId: string): Promise<{
    receipt: OnChainReceipt;
    escalateGas: number;
    recoveryGas: number;
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    const escTx = await (
      this.escrow.connect(this.polRelayer) as ethers.Contract
    ).escalateHoldTimeout(bytesId);
    const escRcpt = await escTx.wait();
    this.recordGas("POLYGON_POS", "escalateHoldTimeout", tradeId, escRcpt);

    const commitRec = await this.fundShare.getTradeCommit(bytesId);
    const committed = Boolean(commitRec.committed);
    const headEthBlock = await this.ethProvider.getBlockNumber();
    const depth = this.config.routeConfig.assetChain.finalityDepthBlocks;
    const ethBlockNum = committed
      ? Number(commitRec.blockNumber)
      : Math.max(1, headEthBlock - depth + 1);
    await this.ensureL1BlockFinalizedOnEscrow(ethBlockNum, tradeId);
    const ethBlock = await this.ethProvider.getBlock(ethBlockNum);
    const ethBlockHash = ethBlock?.hash ?? ethers.id(`eth-blk-${ethBlockNum}`);

    const order = this.orderCache.get(tradeId);
    const proofEpoch = committed
      ? Number(commitRec.commitEpoch)
      : order?.orderEpoch ?? 1;

    const witnessSig = committed
      ? await this.signCommitAttestation(
          tradeId,
          proofEpoch,
          ethBlockNum,
          ethBlockHash
        )
      : await this.signNonCommitAttestation(tradeId, ethBlockNum, ethBlockHash);

    const outcomeCode = committed ? 1 : 2;
    const evHash = ethers.id(`custodian-recovery-${tradeId}-${outcomeCode}`);
    const recTx = await (
      this.escrow.connect(this.polCustodian) as ethers.Contract
    ).resolveEscalatedHold(
      bytesId,
      outcomeCode,
      BigInt(proofEpoch),
      BigInt(ethBlockNum),
      ethBlockHash,
      evHash,
      [witnessSig]
    );
    const recRcpt = await recTx.wait();
    this.recordGas("POLYGON_POS", "resolveEscalatedHold", tradeId, recRcpt);

    const onChain = await this.escrow.getReceipt(bytesId);
    const receipt: OnChainReceipt = {
      receiptId: `rcpt-${tradeId}-${committed ? "PAID" : "REFUNDED"}`,
      tradeId,
      outcome: committed ? "PAID" : "REFUNDED",
      recipient: onChain.recipient,
      usdcAmount: onChain.amount.toString(),
      authorityEpoch: Number(onChain.authorityEpoch),
      evidenceHash: onChain.evidenceHash,
      txHash: recRcpt.hash,
      blockNumber: recRcpt.blockNumber,
      finalized: true,
      emittedAtIso: new Date().toISOString(),
    };

    this.auditStore.recordOnChainReceipt(receipt);
    this.monitor.ingestReceiptFeedback(receipt);

    return {
      receipt,
      escalateGas: Number(escRcpt.gasUsed),
      recoveryGas: Number(recRcpt.gasUsed),
    };
  }

  /**
   * Permissionlessly expires a timed-out Ethereum L1 order (`expireOrderOnTimeout`) and releases any
   * locked seller inventory reservation (`releaseTradeReservation`) using a non-issuer/non-seller signer.
   */
  async expireL1OrderAndReleaseReservation(tradeId: string): Promise<{
    expired: boolean;
    reservationReleased: boolean;
    alreadyCancelled: boolean;
    gasUsed: number;
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    let alreadyCancelled = Boolean(await this.registry.orderCancelled(bytesId));
    const expiryBlk = await this.registry.orderExpiryBlock(bytesId);
    const currentEthBlk = await this.ethProvider.getBlockNumber();
    let gasUsed = 0;
    let expired = false;

    if (!alreadyCancelled && expiryBlk > 0n && BigInt(currentEthBlk) >= expiryBlk) {
      const expTx = await (
        this.registry.connect(this.ethBuyer) as ethers.Contract
      ).expireOrderOnTimeout(bytesId);
      const expRcpt = await expTx.wait();
      gasUsed += Number(expRcpt.gasUsed);
      this.recordGas("ETHEREUM", "expireOrderOnTimeout", tradeId, expRcpt);
      alreadyCancelled = true;
      expired = true;
    }

    let reservationReleased = false;
    const reservedAmt = await this.fundShare.reservedByTrade(bytesId);
    if (alreadyCancelled && reservedAmt > 0n) {
      const relTx = await (
        this.fundShare.connect(this.ethBuyer) as ethers.Contract
      ).releaseTradeReservation(bytesId);
      const relRcpt = await relTx.wait();
      gasUsed += Number(relRcpt.gasUsed);
      this.recordGas("ETHEREUM", "releaseTradeReservation", tradeId, relRcpt);
      reservationReleased = true;
    }

    return { expired, reservationReleased, alreadyCancelled, gasUsed };
  }

  /**
   * Queries on-chain Polygon escrow position age vs `holdTimeoutBlocks` (`fundedBlock + holdTimeoutBlocks`).
   */
  async getHoldTimeoutStatus(tradeId: string): Promise<{
    state: EscrowStatus;
    fundedBlock: number;
    holdTimeoutBlocks: number;
    currentBlock: number;
    escalated: boolean;
    timedOut: boolean;
    policyMode: number;
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    const stateMap: EscrowStatus[] = ["UNFUNDED", "HELD", "PAID", "REFUNDED"];
    const [pos, holdTimeoutBlk, curBlk] = await Promise.all([
      this.escrow.getEscrow(bytesId),
      this.escrow.holdTimeoutBlocks(),
      this.polProvider.getBlockNumber(),
    ]);
    const state = stateMap[Number(pos.state)] ?? "UNFUNDED";
    const fundedBlock = Number(pos.fundedBlock);
    const timeoutBlocks = Number(holdTimeoutBlk);
    return {
      state,
      fundedBlock,
      holdTimeoutBlocks: timeoutBlocks,
      currentBlock: curBlk,
      escalated: Boolean(pos.escalated),
      timedOut: state === "HELD" && curBlk >= fundedBlock + timeoutBlocks,
      policyMode: Number(pos.policyMode),
    };
  }

  /**
   * Permissionless trust-minimized timeout escalation and recovery across Policies A, B, and C:
   * triggers `escalateHoldTimeout` (and permissionless L1 expiry/reservation cleanup if configured),
   * anchors the finalized L1 `stateRoot`, and settles `PAID` or `REFUNDED` via EIP-1186 MPT
   * inclusion or exclusion proofs without requiring `settlementGuard`, `custodianArbitrator`, or `issuerAdmin`.
   */
  async escalateAndRecoverHoldPermissionlessMpt(tradeId: string): Promise<{
    receipt: OnChainReceipt;
    escalateGas: number;
    recoveryGas: number;
    stateRootGasUsed: number;
    l1ExpiryResult: {
      expired: boolean;
      reservationReleased: boolean;
      alreadyCancelled: boolean;
      gasUsed: number;
    };
  }> {
    await this.configureL1StateProofs(false);
    const bytesId = tradeIdToBytes32(tradeId);
    const status = await this.getHoldTimeoutStatus(tradeId);

    let escalateGas = 0;
    if (!status.escalated) {
      const escTx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).escalateHoldTimeout(bytesId);
      const escRcpt = await escTx.wait();
      escalateGas = Number(escRcpt.gasUsed);
      this.recordGas("POLYGON_POS", "escalateHoldTimeout", tradeId, escRcpt);
    }

    const commitRec = await this.fundShare.getTradeCommit(bytesId);
    const committed = Boolean(commitRec.committed);
    const l1ExpiryResult = !committed
      ? await this.expireL1OrderAndReleaseReservation(tradeId)
      : { expired: false, reservationReleased: false, alreadyCancelled: false, gasUsed: 0 };

    const headEthBlock = await this.ethProvider.getBlockNumber();
    const depth = this.config.routeConfig.assetChain.finalityDepthBlocks;
    const ethBlockNum = committed
      ? Number(commitRec.blockNumber)
      : Math.max(1, headEthBlock - depth + 1);
    const stateRootGasUsed = await this.ensureL1BlockFinalizedOnEscrow(ethBlockNum, tradeId);

    const fundShareAddr = await this.fundShare.getAddress();
    const mptBundle = await extractEthereumMptCommitProof(
      this.ethEip1193,
      fundShareAddr,
      bytesId,
      ethBlockNum,
      7
    );
    const evHash = ethers.id(`perm-mpt-timeout-${tradeId}-${ethBlockNum}-${committed ? 1 : 0}`);
    const order = this.orderCache.get(tradeId);
    const recoveryEpoch = committed
      ? Number(commitRec.commitEpoch)
      : Math.max(order?.orderEpoch ?? 1, Number(await this.registry.authorityEpoch()));

    const escrowConn = this.escrow.connect(this.polRelayer) as ethers.Contract;
    let recTx;
    let opName: string;
    if (committed) {
      opName = "paySellerWithMptTimeoutRecovery";
      recTx = await escrowConn.paySellerWithMptTimeoutRecovery(bytesId, evHash, {
        ethBlockNumber: BigInt(ethBlockNum),
        accountProof: mptBundle.accountProof,
        committedSlotProof: mptBundle.committedSlotProof,
        commitEpochSlotProof: mptBundle.commitEpochSlotProof,
      });
    } else if (status.policyMode === 2) {
      opName = "refundBuyerWithMptExclusionProof";
      recTx = await escrowConn.refundBuyerWithMptExclusionProof(
        bytesId,
        BigInt(recoveryEpoch),
        BigInt(ethBlockNum),
        evHash,
        mptBundle.accountProof,
        mptBundle.committedSlotProof
      );
    } else {
      opName = "refundBuyerWithMptTimeoutExclusion";
      recTx = await escrowConn.refundBuyerWithMptTimeoutExclusion(
        bytesId,
        BigInt(recoveryEpoch),
        BigInt(ethBlockNum),
        evHash,
        mptBundle.accountProof,
        mptBundle.committedSlotProof
      );
    }

    const recRcpt = await recTx.wait();
    this.recordGas("POLYGON_POS", opName, tradeId, recRcpt);

    const onChain = await this.escrow.getReceipt(bytesId);
    const receipt: OnChainReceipt = {
      receiptId: `rcpt-mpt-timeout-${tradeId}-${committed ? "PAID" : "REFUNDED"}`,
      tradeId,
      outcome: committed ? "PAID" : "REFUNDED",
      recipient: onChain.recipient,
      usdcAmount: onChain.amount.toString(),
      authorityEpoch: Number(onChain.authorityEpoch),
      evidenceHash: onChain.evidenceHash,
      txHash: recRcpt.hash,
      blockNumber: recRcpt.blockNumber,
      finalized: true,
      emittedAtIso: new Date().toISOString(),
    };

    this.auditStore.recordOnChainReceipt(receipt);
    this.monitor.ingestReceiptFeedback(receipt);

    return {
      receipt,
      escalateGas,
      recoveryGas: Number(recRcpt.gasUsed),
      stateRootGasUsed,
      l1ExpiryResult,
    };
  }

  /**
   * Configures hold timeout window (`holdTimeoutBlocks`) and on-chain finality depths
   * for RQ5 premature-timeout vs finality-lag experiments.
   */
  async setHoldTimeoutAndFinalityBounds(
    holdTimeoutBlocks: number,
    ethFinalityDepthBlocks: number,
    polFinalityDepthBlocks: number
  ): Promise<void> {
    const custodianAddr = await this.polCustodian.getAddress();
    const lightClientAddr = this.l1LightClient
      ? await this.l1LightClient.getAddress()
      : ethers.ZeroAddress;
    await (
      await (this.escrow.connect(this.polCustodian) as ethers.Contract).setCustodianConfig(
        custodianAddr,
        holdTimeoutBlocks
      )
    ).wait();
    await (
      await (this.escrow.connect(this.polCustodian) as ethers.Contract).setL1FinalityConfig(
        ethFinalityDepthBlocks,
        polFinalityDepthBlocks,
        0,
        lightClientAddr,
        this.strictLightClientOnly
      )
    ).wait();
  }

  /**
   * Returns the L1 block number where `tradeCommits[tradeId]` was recorded (0 if uncommitted).
   */
  async getL1CommitBlockNumber(tradeId: string): Promise<number> {
    const bytesId = tradeIdToBytes32(tradeId);
    const rec = await this.fundShare.getTradeCommit(bytesId);
    return rec.committed ? Number(rec.blockNumber) : 0;
  }

  /**
   * Probes whether an unprivileged backup relayer (`polRelayer`, non-guard) can settle via legacy
   * `paySeller` or via permissionless `paySellerWithMptProof` before hold timeout expires.
   */
  async probeRelayerCrashPreTimeoutRecovery(
    tradeId: string,
    ethBlockNumber: number
  ): Promise<{
    guardEntrypointRejected: boolean;
    permissionlessMptSettled: boolean;
    revertReason?: string;
    receipt?: OnChainReceipt;
  }> {
    const bytesId = tradeIdToBytes32(tradeId);
    let guardRejected = false;
    try {
      const tx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).paySeller(bytesId, 1, ethers.id(`unpriv-guard-${tradeId}`));
      await tx.wait();
    } catch {
      guardRejected = true;
    }

    try {
      const mptRes = await this.paySellerViaMptProof(tradeId, ethBlockNumber);
      return {
        guardEntrypointRejected: guardRejected,
        permissionlessMptSettled: true,
        receipt: mptRes.receipt,
      };
    } catch (err) {
      return {
        guardEntrypointRejected: guardRejected,
        permissionlessMptSettled: false,
        revertReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Attempts a premature permissionless MPT exclusion refund at `ethBlockNumber` after timeout
   * escalation; used to verify on-chain `_requireL1Finalized` and non-commit revert guards.
   */
  async tryPermissionlessMptExclusionRefund(
    tradeId: string,
    ethBlockNumber: number
  ): Promise<{ escalated: boolean; accepted: boolean; escalateGas: number; revertReason?: string }> {
    await this.configureL1StateProofs(false);
    const bytesId = tradeIdToBytes32(tradeId);
    const fundShareAddr = await this.fundShare.getAddress();
    const mptBundle = await extractEthereumMptCommitProof(
      this.ethEip1193,
      fundShareAddr,
      bytesId,
      ethBlockNumber,
      7
    );
    const order = this.orderCache.get(tradeId);
    const epoch = order?.orderEpoch ?? 1;
    const status = await this.getHoldTimeoutStatus(tradeId);
    const escrowConn = this.escrow.connect(this.polRelayer) as ethers.Contract;
    let escalated = status.escalated;
    let escalateGas = 0;
    try {
      if (!escalated) {
        const escRcpt = await (await escrowConn.escalateHoldTimeout(bytesId)).wait();
        escalated = true;
        escalateGas = Number(escRcpt.gasUsed);
        this.recordGas("POLYGON_POS", "escalateHoldTimeout", tradeId, escRcpt);
      }
      const tx =
        status.policyMode === 2
          ? await escrowConn.refundBuyerWithMptExclusionProof(
              bytesId,
              BigInt(epoch),
              BigInt(ethBlockNumber),
              ethers.id(`premature-excl-${tradeId}`),
              mptBundle.accountProof,
              mptBundle.committedSlotProof
            )
          : await escrowConn.refundBuyerWithMptTimeoutExclusion(
              bytesId,
              BigInt(epoch),
              BigInt(ethBlockNumber),
              ethers.id(`premature-excl-${tradeId}`),
              mptBundle.accountProof,
              mptBundle.committedSlotProof
            );
      await tx.wait();
      return { escalated, accepted: true, escalateGas };
    } catch (err) {
      return {
        escalated,
        accepted: false,
        escalateGas,
        revertReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Configures L1 `TokenizedFundShare` storage-slot verification and optional `ZkStateProofVerifier`
   * on the Polygon PoS escrow contract.
   */
  async configureL1StateProofs(withZkVerifier = false): Promise<{ zkDeployGas: number; vkSetupGas: number }> {
    const root = resolveWorkspaceRoot();
    const fundShareAddr = await this.fundShare.getAddress();
    let zkDeployGas = 0;
    let vkSetupGas = 0;

    if (withZkVerifier && !this.zkVerifierContract) {
      const zkArt = loadContractArtifact(
        root,
        "polygon/ZkStateProofVerifier.sol/ZkStateProofVerifier.json"
      );
      const factory = new ethers.ContractFactory(zkArt.abi, zkArt.bytecode, this.polCustodian);
      const deployed = await factory.deploy();
      const depRcpt = await deployed.deploymentTransaction()?.wait();
      zkDeployGas = Number(depRcpt?.gasUsed ?? 0n);
      await deployed.waitForDeployment();
      this.zkVerifierContract = deployed as ethers.Contract;

      if (!this.zkManifest) {
        this.zkManifest = loadCompiledZkCircuitManifest(root);
      }
      const evmVk = this.zkManifest.circuits.l1StateInclusion.evmVk;
      const vkTx = await this.zkVerifierContract.setVerifyingKey(
        evmVk.alpha1.map((x) => BigInt(x)),
        evmVk.beta2.map((r) => r.map((x) => BigInt(x))),
        evmVk.gamma2.map((r) => r.map((x) => BigInt(x))),
        evmVk.delta2.map((r) => r.map((x) => BigInt(x))),
        evmVk.ic.map((pt) => pt.map((x) => BigInt(x)))
      );
      const vkRcpt = await vkTx.wait();
      vkSetupGas = Number(vkRcpt.gasUsed);
    }

    const zkAddr = this.zkVerifierContract
      ? await this.zkVerifierContract.getAddress()
      : ethers.ZeroAddress;
    if (!this.l1ProofsConfigured || withZkVerifier) {
      await (
        await (this.escrow.connect(this.polCustodian) as ethers.Contract).setL1ProofConfig(
          fundShareAddr,
          7,
          zkAddr
        )
      ).wait();
      this.l1ProofsConfigured = true;
    }

    return { zkDeployGas, vkSetupGas };
  }

  /**
   * Deploys `EthereumL1LightClient` backed by an 8-input BN254 `ZkStateProofVerifier`
   * loaded with the real compiled Circom 2 `beacon_finality_checkpoint.circom` verifying key,
   * and binds it to `CrossChainSettlementEscrow` (`strictMode = true` disables witness root oracles).
   */
  async enableBeaconLightClient(
    strictMode = true,
    minCheckpointAgePolBlocks = 0
  ): Promise<{ lightClientAddress: string; deployGas: number }> {
    const root = resolveWorkspaceRoot();
    let deployGas = 0;

    if (!this.zkManifest) {
      this.zkManifest = loadCompiledZkCircuitManifest(root);
    }
    if (this.beaconCommitteeKeys.length === 0) {
      const comm = await deriveBeaconSyncCommittee("ETHEREUM_BEACON_SYNC_COMMITTEE_V1");
      this.beaconCommitteeKeys = comm.committeeMemberKeys;
      this.beaconCommitteeRoot = comm.syncCommitteeRootBytes32;
    }

    if (!this.beaconZkVerifier) {
      const zkArt = loadContractArtifact(
        root,
        "polygon/ZkStateProofVerifier.sol/ZkStateProofVerifier.json"
      );
      const zkDeploy = await new ethers.ContractFactory(
        zkArt.abi,
        zkArt.bytecode,
        this.polCustodian
      ).deploy();
      const zkRcpt = await zkDeploy.deploymentTransaction()?.wait();
      deployGas += Number(zkRcpt?.gasUsed ?? 0n);
      await zkDeploy.waitForDeployment();
      this.beaconZkVerifier = zkDeploy as ethers.Contract;

      const beaconVk = this.zkManifest.circuits.beaconFinalityCheckpoint.evmVk;
      const vkRcpt = await (
        await this.beaconZkVerifier.setVerifyingKey(
          beaconVk.alpha1.map((x) => BigInt(x)),
          beaconVk.beta2.map((r) => r.map((x) => BigInt(x))),
          beaconVk.gamma2.map((r) => r.map((x) => BigInt(x))),
          beaconVk.delta2.map((r) => r.map((x) => BigInt(x))),
          beaconVk.ic.map((pt) => pt.map((x) => BigInt(x)))
        )
      ).wait();
      deployGas += Number(vkRcpt.gasUsed);
    }

    if (!this.l1LightClient) {
      const lcArt = loadContractArtifact(
        root,
        "polygon/EthereumL1LightClient.sol/EthereumL1LightClient.json"
      );
      const lcDeploy = await new ethers.ContractFactory(
        lcArt.abi,
        lcArt.bytecode,
        this.polCustodian
      ).deploy(
        await this.beaconZkVerifier.getAddress(),
        this.beaconCommitteeRoot,
        1n,
        BigInt(this.config.routeConfig.assetChain.finalityDepthBlocks)
      );
      const lcRcpt = await lcDeploy.deploymentTransaction()?.wait();
      deployGas += Number(lcRcpt?.gasUsed ?? 0n);
      await lcDeploy.waitForDeployment();
      this.l1LightClient = lcDeploy as ethers.Contract;
    }

    const lightClientAddress = await this.l1LightClient.getAddress();
    this.strictLightClientOnly = strictMode;
    await (
      await (this.escrow.connect(this.polCustodian) as ethers.Contract).setL1FinalityConfig(
        this.config.routeConfig.assetChain.finalityDepthBlocks,
        this.config.routeConfig.escrowChain.finalityDepthBlocks,
        minCheckpointAgePolBlocks,
        lightClientAddress,
        strictMode
      )
    ).wait();

    return { lightClientAddress, deployGas };
  }

  async submitL1FinalizedCheckpointViaBeacon(
    targetEthBlock: number,
    tradeIdForGas?: string
  ): Promise<number> {
    if (!this.l1LightClient || this.beaconCommitteeKeys.length === 0) {
      await this.enableBeaconLightClient(this.strictLightClientOnly);
    }
    const existing = await this.l1LightClient!.getFinalizedStateRootInfo(targetEthBlock);
    if (existing.finalized) return 0;

    const headBlockNum = await this.ethProvider.getBlockNumber();
    const { rlpHeaders, targetBlock, headBlock } = await extractEthereumHeaderChain(
      this.ethEip1193,
      targetEthBlock,
      headBlockNum
    );
    const zkProof = await generateCompiledCircomBeaconProof({
      syncCommitteeRoot: this.beaconCommitteeRoot,
      committeeMemberKeys: this.beaconCommitteeKeys,
      attestedHeadHash: headBlock.hash,
      targetBlockHash: targetBlock.hash,
      attestedHeadBlock: BigInt(headBlockNum),
      targetBlockNumber: BigInt(targetEthBlock),
    });

    const tx = await (
      this.l1LightClient!.connect(this.polRelayer) as ethers.Contract
    ).submitBeaconFinalizedHeaderChain(rlpHeaders, 0, zkProof.a, zkProof.b, zkProof.c);
    const rcpt = await tx.wait();
    if (tradeIdForGas) {
      this.recordGas("POLYGON_POS", "submitBeaconFinalizedHeaderChain", tradeIdForGas, rcpt);
    }
    return Number(rcpt.gasUsed);
  }

  async submitL1StateRootViaWitness(
    ethBlockNumber: number,
    _expectedStateRoot?: string,
    tradeIdForGas?: string
  ): Promise<number> {
    const ckpt = await this.escrow.getL1Checkpoint(ethBlockNumber);
    const finState = await this.escrow.getL1FinalityState();
    if (
      ckpt.blockHash !== ethers.ZeroHash &&
      finState.l1HeadBlock >= BigInt(ethBlockNumber) &&
      finState.l1HeadBlock - BigInt(ethBlockNumber) + 1n >= finState.ethFinalityDepthBlocks
    ) {
      return 0;
    }

    const headBlockNum = await this.ethProvider.getBlockNumber();
    const targetBlk = await this.ethEip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(ethBlockNumber), false],
    });
    const headBlk = await this.ethEip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(headBlockNum), false],
    });
    if (!targetBlk?.hash || !targetBlk?.stateRoot || !headBlk?.hash) {
      throw new Error(`Missing L1 block data for checkpoint #${ethBlockNumber} (head #${headBlockNum})`);
    }

    const witnessSig = await this.polGuard.signTypedData(
      this.eip712Domain,
      EIP712_STATE_ROOT_TYPES,
      {
        ethBlockNumber: BigInt(ethBlockNumber),
        blockHash: targetBlk.hash,
        stateRoot: targetBlk.stateRoot,
        attestedHeadBlock: BigInt(headBlockNum),
        attestedHeadBlockHash: headBlk.hash,
      }
    );
    const tx = await (
      this.escrow.connect(this.polRelayer) as ethers.Contract
    ).submitL1StateRootWithQuorum(
      ethBlockNumber,
      targetBlk.hash,
      targetBlk.stateRoot,
      headBlockNum,
      headBlk.hash,
      [witnessSig]
    );
    const rcpt = await tx.wait();
    if (tradeIdForGas) {
      this.recordGas("POLYGON_POS", "submitL1StateRootWithQuorum", tradeIdForGas, rcpt);
    }
    return Number(rcpt.gasUsed);
  }

  async ensureL1BlockFinalizedOnEscrow(
    targetEthBlock: number,
    tradeIdForGas?: string
  ): Promise<number> {
    if (this.l1LightClient) {
      const lcInfo = await this.l1LightClient.getFinalizedStateRootInfo(targetEthBlock);
      if (lcInfo.finalized) return 0;
      if (this.strictLightClientOnly) {
        return this.submitL1FinalizedCheckpointViaBeacon(targetEthBlock, tradeIdForGas);
      }
    }
    return this.submitL1StateRootViaWitness(targetEthBlock, undefined, tradeIdForGas);
  }

  /**
   * Prepare payout calldata as soon as the Ethereum commit is included. The returned
   * callback revalidates the block and submits through the existing escrow finality checks.
   */
  async prepareMptPayout(tradeId: string, ethBlockNumber: number) {
    const preparationStartedAt = performance.now();
    const order = this.orderCache.get(tradeId);
    if (!order) throw new Error(`Unknown tradeId in bridge orderCache: ${tradeId}`);

    const bytesId = tradeIdToBytes32(tradeId);
    const fundShareAddr = await this.fundShare.getAddress();
    const mptBundle = await extractEthereumMptCommitProof(
      this.ethEip1193,
      fundShareAddr,
      bytesId,
      ethBlockNumber,
      7
    );
    if (
      BigInt(mptBundle.committedSlotValue) !== 1n ||
      BigInt(mptBundle.commitEpochSlotValue) < BigInt(order.orderEpoch)
    ) {
      throw new Error(`No valid share commit for ${tradeId} at Ethereum block #${ethBlockNumber}`);
    }

    const issuerSig = await this.signIssuerDecision(order, order.orderEpoch, "COMMIT_AUTHORIZED");
    const evHash = ethers.id(`mpt-pay-${tradeId}-${ethBlockNumber}`);
    const payout = await (
      this.escrow.connect(this.polRelayer) as ethers.Contract
    ).paySellerWithMptProof.populateTransaction(
      bytesId,
      BigInt(order.orderEpoch),
      evHash,
      [issuerSig],
      {
        ethBlockNumber: BigInt(ethBlockNumber),
        accountProof: mptBundle.accountProof,
        committedSlotProof: mptBundle.committedSlotProof,
        commitEpochSlotProof: mptBundle.commitEpochSlotProof,
      }
    );
    const preparationMs = performance.now() - preparationStartedAt;

    return async () => {
      const revalidationStartedAt = performance.now();
      const canonical = await this.ethEip1193.request({
        method: "eth_getBlockByNumber",
        params: [ethers.toQuantity(ethBlockNumber), false],
      });
      if (canonical?.hash !== mptBundle.blockHash || canonical.stateRoot !== mptBundle.stateRoot) {
        throw new Error(`Prepared MPT payout is stale for ${tradeId} at Ethereum block #${ethBlockNumber}`);
      }
      const revalidationMs = performance.now() - revalidationStartedAt;

      await this.configureL1StateProofs(false);
      const checkpointStartedAt = performance.now();
      const stateRootGasUsed = await this.ensureL1BlockFinalizedOnEscrow(ethBlockNumber, tradeId);
      const payoutStartedAt = performance.now();
      const tx = await this.polRelayer.sendTransaction(payout);
      const payoutSubmittedAt = performance.now();
      const rcpt = await tx.wait();
      const payoutIncludedAtMs = performance.now();
      if (!rcpt) throw new Error(`Missing Polygon MPT payout receipt for ${tradeId}`);
      this.recordGas("POLYGON_POS", "paySellerWithMptProof", tradeId, rcpt);

      const onChain = await this.escrow.getReceipt(bytesId);
      const receipt: OnChainReceipt = {
        receiptId: `rcpt-mpt-${tradeId}`,
        tradeId,
        outcome: "PAID",
        recipient: onChain.recipient,
        usdcAmount: onChain.amount.toString(),
        authorityEpoch: Number(onChain.authorityEpoch),
        evidenceHash: onChain.evidenceHash,
        txHash: rcpt.hash,
        blockNumber: rcpt.blockNumber,
        finalized: true,
        emittedAtIso: new Date().toISOString(),
      };
      this.auditStore.recordOnChainReceipt(receipt);
      this.monitor.ingestReceiptFeedback(receipt);

      return {
        receipt,
        gasUsed: Number(rcpt.gasUsed),
        stateRootGasUsed,
        calldataBytes: mptBundle.calldataBytesEstimate + 96,
        timing: {
          preparationMs,
          revalidationMs,
          checkpointMs: payoutStartedAt - checkpointStartedAt,
          payoutSubmissionMs: payoutSubmittedAt - payoutStartedAt,
          payoutReceiptWaitMs: payoutIncludedAtMs - payoutSubmittedAt,
          payoutInclusionMs: payoutIncludedAtMs - payoutStartedAt,
          payoutIncludedAtMs,
        },
      };
    };
  }

  /** Settles against a finalized Ethereum state root, preparing the proof on demand. */
  async paySellerViaMptProof(tradeId: string, ethBlockNumber: number) {
    const submitPayout = await this.prepareMptPayout(tradeId, ethBlockNumber);
    return submitPayout();
  }

  /**
   * Settles `PAID` across independent Hardhat EVMs using a real compiled Circom 2 Groth16
   * Poseidon state-inclusion proof (`l1_state_inclusion.circom`) bound to Ethereum L1
   * `stateRoot` and L1 Poseidon commitment root `l1PoseidonRoots[ethBlockNumber]`.
   */
  async paySellerViaZkProof(
    tradeId: string,
    ethBlockNumber: number
  ): Promise<{
    receipt: OnChainReceipt;
    gasUsed: number;
    stateRootGasUsed: number;
    calldataBytes: number;
  }> {
    await this.configureL1StateProofs(true);
    const order = this.orderCache.get(tradeId);
    if (!order || !this.zkVerifierContract) {
      throw new Error(`ZK verifier or trade ${tradeId} not initialized`);
    }

    const bytesId = tradeIdToBytes32(tradeId);
    const fundShareAddr = await this.fundShare.getAddress();
    const headBlockNum = await this.ethProvider.getBlockNumber();
    const targetBlk = await this.ethEip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(ethBlockNumber), false],
    });
    const headBlk = await this.ethEip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(headBlockNum), false],
    });
    const stateRoot: string = targetBlk.stateRoot;

    const commitRec = await this.fundShare.getTradeCommit(bytesId);
    const commitEpoch = BigInt(commitRec.commitEpoch);
    const entriesMap = new Map(
      this.committedTradesHistory
        .filter((e) => Number(e.blockNumber) <= ethBlockNumber)
        .map((e) => [e.tradeIdBytes32, e])
    );
    if (!entriesMap.has(bytesId)) {
      entriesMap.set(bytesId, {
        tradeIdBytes32: bytesId,
        commitEpoch,
        blockNumber: BigInt(commitRec.blockNumber),
      });
    }
    const entries = Array.from(entriesMap.values()).map((c) => ({
      stateRoot,
      ethFundShareAddress: fundShareAddr,
      storageSlotIndex: 7,
      tradeIdBytes32: c.tradeIdBytes32,
      commitEpoch: c.commitEpoch,
      committed: 1n,
      blockNumber: c.blockNumber,
    }));
    const targetIndex = entries.findIndex((e) => e.tradeIdBytes32 === bytesId);

    const zkProof = await generateCompiledCircomStateProof({
      entries,
      targetIndex,
    });

    let stateRootGasUsed = 0;
    if (this.strictLightClientOnly) {
      stateRootGasUsed += await this.ensureL1BlockFinalizedOnEscrow(ethBlockNumber, tradeId);
    }
    const existingPoseidon = await this.escrow.l1PoseidonRoots(ethBlockNumber);
    if (existingPoseidon === ethers.ZeroHash) {
      const posRootSig = await this.polGuard.signTypedData(
        this.eip712Domain,
        EIP712_POSEIDON_ROOT_TYPES,
        {
          ethBlockNumber: BigInt(ethBlockNumber),
          blockHash: targetBlk.hash,
          stateRoot,
          poseidonStateRoot: zkProof.poseidonStateRootBytes32,
          attestedHeadBlock: BigInt(headBlockNum),
          attestedHeadBlockHash: headBlk.hash,
        }
      );
      const rootTx = await (
        this.escrow.connect(this.polRelayer) as ethers.Contract
      ).submitL1PoseidonRootWithQuorum(
        ethBlockNumber,
        targetBlk.hash,
        stateRoot,
        zkProof.poseidonStateRootBytes32,
        headBlockNum,
        headBlk.hash,
        [posRootSig]
      );
      const rootRcpt = await rootTx.wait();
      stateRootGasUsed += Number(rootRcpt.gasUsed);
      this.recordGas("POLYGON_POS", "submitL1PoseidonRootWithQuorum", tradeId, rootRcpt);
    }

    const issuerSig = await this.signIssuerDecision(order, order.orderEpoch, "COMMIT_AUTHORIZED");
    const evHash = ethers.id(`zk-pay-${tradeId}-${ethBlockNumber}`);
    const tx = await (
      this.escrow.connect(this.polRelayer) as ethers.Contract
    ).paySellerWithZkStateProof(
      bytesId,
      evHash,
      [issuerSig],
      {
        ethBlockNumber: BigInt(ethBlockNumber),
        decisionEpoch: BigInt(order.orderEpoch),
        commitEpoch,
        poseidonStateRoot: zkProof.poseidonStateRoot,
        a: zkProof.a,
        b: zkProof.b,
        c: zkProof.c,
      }
    );
    const rcpt = await tx.wait();
    this.recordGas("POLYGON_POS", "paySellerWithZkStateProof", tradeId, rcpt);

    const onChain = await this.escrow.getReceipt(bytesId);
    const receipt: OnChainReceipt = {
      receiptId: `rcpt-zk-${tradeId}`,
      tradeId,
      outcome: "PAID",
      recipient: onChain.recipient,
      usdcAmount: onChain.amount.toString(),
      authorityEpoch: Number(onChain.authorityEpoch),
      evidenceHash: onChain.evidenceHash,
      txHash: rcpt.hash,
      blockNumber: rcpt.blockNumber,
      finalized: true,
      emittedAtIso: new Date().toISOString(),
    };
    this.auditStore.recordOnChainReceipt(receipt);
    this.monitor.ingestReceiptFeedback(receipt);

    return {
      receipt,
      gasUsed: Number(rcpt.gasUsed),
      stateRootGasUsed,
      calldataBytes: zkProof.calldataBytes + 128,
    };
  }

  async getChainSnapshot(tradeId: string): Promise<DualChainSnapshotState> {
    const bytesId = tradeIdToBytes32(tradeId);
    const [
      epoch,
      eligible,
      sellerShares,
      buyerShares,
      buyerUsdc,
      escrowUsdc,
      sellerUsdc,
      escrowPos,
      holdPos,
    ] = await Promise.all([
      this.registry.authorityEpoch(),
      this.registry.isEligible(this.buyerAddress),
      this.fundShare.balanceOf(this.sellerAddress),
      this.fundShare.balanceOf(this.buyerAddress),
      this.usdc.balanceOf(this.buyerAddress),
      this.usdc.balanceOf(await this.escrow.getAddress()),
      this.usdc.balanceOf(this.sellerAddress),
      this.escrow.getEscrow(bytesId),
      this.escrow.getHoldReview(bytesId),
    ]);

    const stateMap: EscrowStatus[] = ["UNFUNDED", "HELD", "PAID", "REFUNDED"];
    const shareDec = this.config.fundTerms.shareDecimals;
    const usdcDec = this.config.routeConfig.escrowChain.escrowAssetDecimals ?? 6;

    return {
      registryEpoch: Number(epoch),
      buyerEligible: Boolean(eligible),
      sellerShares: ethers.formatUnits(sellerShares, shareDec),
      buyerShares: ethers.formatUnits(buyerShares, shareDec),
      buyerUsdc: ethers.formatUnits(buyerUsdc, usdcDec),
      escrowUsdc: ethers.formatUnits(escrowUsdc, usdcDec),
      sellerUsdc: ethers.formatUnits(sellerUsdc, usdcDec),
      escrowState: stateMap[Number(escrowPos.state)] ?? "UNFUNDED",
      holdReview: {
        active: Boolean(holdPos.active),
        recorder: holdPos.recorder,
        recordedBlock: Number(holdPos.recordedBlock),
        holdCount: Number(holdPos.holdCount),
        holdEpoch: Number(holdPos.holdEpoch),
        ruleIdHash: holdPos.ruleIdHash,
        evidenceHash: holdPos.evidenceHash,
      },
    };
  }
}
