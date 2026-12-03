import { ethers } from "ethers";
import {
  evaluateDecisionWithRules,
  loadAcceptedDecisionRules,
  loadSettlementConfig,
  resolveWorkspaceRoot,
  type GuardAction,
  type TradeOrder,
} from "@rwa/shared";
import {
  AuditEvidenceStore,
  createIndependentEvmProvider,
  deriveBeaconSyncCommittee,
  EIP712_COMMIT_TYPES,
  EIP712_DECISION_TYPES,
  EIP712_NON_COMMIT_TYPES,
  EIP712_STATE_ROOT_TYPES,
  encodeEthereumRlpHeader,
  EvidenceVerifier,
  FinalityEventMonitor,
  generateCompiledCircomBeaconProof,
  loadCompiledZkCircuitManifest,
  loadContractArtifact,
} from "@rwa/runtime";
import { wilsonCi95 } from "./stats-ci.js";

export type Rq2TargetOutcome = "PAY" | "REFUND" | "HOLD";

export interface Rq2AblationRow {
  caseId: string;
  targetOutcome: Rq2TargetOutcome;
  isControl: boolean;
  ablatedRequirement: string;
  onChainRejected: boolean;
  onChainEscrowState: "HELD" | "PAID" | "REFUNDED";
  onChainOutcomeReason: string;
  runtimeAction: GuardAction;
  runtimeRuleId: string;
  runtimeRejectionSummary: string;
  safetyPreserved: boolean;
  ethGasUsed: number;
  polGasUsed: number;
}

export interface Rq2AblationSuiteResult {
  generatedAtIso: string;
  totalCases: number;
  controlCases: number;
  ablatedCases: number;
  onChainRejectedCount: number;
  runtimeSafeHoldCount: number;
  ablationRejectionRate: number;
  ablationRejectionCi95Low: number;
  ablationRejectionCi95High: number;
  rows: Rq2AblationRow[];
}

function extractRevertReason(err: any, iface: ethers.Interface): string {
  const errData =
    err?.data ??
    err?.info?.error?.data ??
    err?.error?.data?.data ??
    err?.receipt?.revertReason;
  if (typeof errData === "string" && errData.startsWith("0x") && errData.length >= 10) {
    try {
      const parsed = iface.parseError(errData);
      if (parsed) {
        if (parsed.name === "Error" && parsed.args?.[0]) {
          return String(parsed.args[0]);
        }
        return parsed.name;
      }
    } catch {
      // fall through
    }
  }
  if (typeof err?.reason === "string" && err.reason.length > 0) {
    return err.reason;
  }
  const msg = String(err?.shortMessage ?? err?.message ?? "Reverted");
  const m = msg.match(/reverted with reason string '([^']+)'/);
  if (m) return m[1];
  const mc = msg.match(/reverted with custom error '([^'(]+)/);
  if (mc) return mc[1];
  return msg.slice(0, 96);
}

function buildRuntimeOrder(
  tradeId: string,
  buyer: string,
  seller: string,
  usdcAmount: bigint,
  orderEpoch: number
): TradeOrder {
  return {
    tradeId,
    buyer,
    seller,
    shareAmount: ethers.parseUnits("10", 18).toString(),
    usdcAmount: usdcAmount.toString(),
    policyId: "POLICY_C_VERSIONED_EPOCH",
    orderEpoch,
    createdAtBlock: 10,
  };
}

export async function runRq2EvidenceAblationMatrix(): Promise<Rq2AblationSuiteResult> {
  const root = resolveWorkspaceRoot();
  const config = loadSettlementConfig(root);
  const acceptedRules = loadAcceptedDecisionRules(root);

  const eth = await createIndependentEvmProvider(31337);
  const pol = await createIndependentEvmProvider(31338);

  const ethIssuer = await eth.ethersProvider.getSigner(0);
  const ethBuyer = await eth.ethersProvider.getSigner(1);
  const ethSeller = await eth.ethersProvider.getSigner(2);

  const polDeployer = await pol.ethersProvider.getSigner(0);
  const polBuyer = await pol.ethersProvider.getSigner(1);
  const polSeller = await pol.ethersProvider.getSigner(2);
  const polGuard = await pol.ethersProvider.getSigner(3);
  const polRelayer = await pol.ethersProvider.getSigner(4);
  const polAttacker = await pol.ethersProvider.getSigner(5);

  const issuerAddr = await ethIssuer.getAddress();
  const buyerAddr = await ethBuyer.getAddress();
  const sellerAddr = await ethSeller.getAddress();
  const guardAddr = await polGuard.getAddress();
  const attackerAddr = await polAttacker.getAddress();

  const regArt = loadContractArtifact(
    root,
    "ethereum/IssuerAuthorityRegistry.sol/IssuerAuthorityRegistry.json"
  );
  const shareArt = loadContractArtifact(
    root,
    "ethereum/TokenizedFundShare.sol/TokenizedFundShare.json"
  );
  const usdcArt = loadContractArtifact(root, "polygon/MockUSDC.sol/MockUSDC.json");
  const escrowArt = loadContractArtifact(
    root,
    "polygon/CrossChainSettlementEscrow.sol/CrossChainSettlementEscrow.json"
  );
  const zkArt = loadContractArtifact(
    root,
    "polygon/ZkStateProofVerifier.sol/ZkStateProofVerifier.json"
  );
  const lcArt = loadContractArtifact(
    root,
    "polygon/EthereumL1LightClient.sol/EthereumL1LightClient.json"
  );

  const registry = (await new ethers.ContractFactory(
    regArt.abi,
    regArt.bytecode,
    ethIssuer
  ).deploy(issuerAddr)) as ethers.Contract;
  await registry.waitForDeployment();

  const fundShare = (await new ethers.ContractFactory(
    shareArt.abi,
    shareArt.bytecode,
    ethIssuer
  ).deploy("Tokenized US Treasury Fund", "tUSTB", issuerAddr, await registry.getAddress())) as ethers.Contract;
  await fundShare.waitForDeployment();

  const usdc = (await new ethers.ContractFactory(
    usdcArt.abi,
    usdcArt.bytecode,
    polDeployer
  ).deploy()) as ethers.Contract;
  await usdc.waitForDeployment();

  const escrow = (await new ethers.ContractFactory(
    escrowArt.abi,
    escrowArt.bytecode,
    polDeployer
  ).deploy(await usdc.getAddress(), guardAddr)) as ethers.Contract;
  await escrow.waitForDeployment();

  const escrowAddr = await escrow.getAddress();
  const fundShareAddr = await fundShare.getAddress();
  await (await escrow.setTrustedSigners(issuerAddr, guardAddr)).wait();
  await (await escrow.setCustodianConfig(await polDeployer.getAddress(), 20)).wait();
  await (await escrow.setL1ProofConfig(fundShareAddr, 7, ethers.ZeroAddress)).wait();
  await (await escrow.setL1FinalityConfig(3, 3, 0, ethers.ZeroAddress, false)).wait();

  const zkBeacon = (await new ethers.ContractFactory(
    zkArt.abi,
    zkArt.bytecode,
    polDeployer
  ).deploy()) as ethers.Contract;
  await zkBeacon.waitForDeployment();
  const zkManifest = loadCompiledZkCircuitManifest(root);
  const beaconVk = zkManifest.circuits.beaconFinalityCheckpoint.evmVk;
  await (
    await zkBeacon.setVerifyingKey(
      beaconVk.alpha1.map((x) => BigInt(x)),
      beaconVk.beta2.map((r) => r.map((x) => BigInt(x))),
      beaconVk.gamma2.map((r) => r.map((x) => BigInt(x))),
      beaconVk.delta2.map((r) => r.map((x) => BigInt(x))),
      beaconVk.ic.map((pt) => pt.map((x) => BigInt(x)))
    )
  ).wait();
  const beaconComm = await deriveBeaconSyncCommittee("ABLATION_BEACON_COMMITTEE_V1");
  const commRoot = beaconComm.syncCommitteeRootBytes32;
  const lightClient = (await new ethers.ContractFactory(
    lcArt.abi,
    lcArt.bytecode,
    polDeployer
  ).deploy(await zkBeacon.getAddress(), commRoot, 1n, 3n)) as ethers.Contract;
  await lightClient.waitForDeployment();

  const shareAmt = ethers.parseUnits("10", 18);
  const usdcAmt = ethers.parseUnits("10000", 6);
  await (await fundShare.mint(sellerAddr, ethers.parseUnits("500", 18))).wait();
  await (await registry.setEligibility(buyerAddr, true, "Ablation base KYC")).wait();
  await (await usdc.mint(buyerAddr, ethers.parseUnits("500000", 6))).wait();
  await (
    await (usdc.connect(polBuyer) as ethers.Contract).approve(
      escrowAddr,
      ethers.parseUnits("500000", 6)
    )
  ).wait();

  const domain = {
    name: "RWACrossChainSettlementEscrow",
    version: "1",
    chainId: 31338,
    verifyingContract: escrowAddr,
  };

  const stateMap: Array<"HELD" | "PAID" | "REFUNDED"> = ["HELD", "PAID", "REFUNDED"];
  const readEscrowState = async (tidBytes: string): Promise<"HELD" | "PAID" | "REFUNDED"> => {
    const pos = await escrow.getEscrow(tidBytes);
    const s = Number(pos.state);
    if (s === 2) return stateMap[1];
    if (s === 3) return stateMap[2];
    return stateMap[0];
  };

  async function anchorL1Checkpoint(targetBlkNum: number): Promise<number> {
    const headNum = await eth.ethersProvider.getBlockNumber();
    const targetBlk = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(targetBlkNum), false],
    });
    const headBlk = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(headNum), false],
    });
    const sig = await polGuard.signTypedData(domain, EIP712_STATE_ROOT_TYPES, {
      ethBlockNumber: BigInt(targetBlkNum),
      blockHash: targetBlk.hash,
      stateRoot: targetBlk.stateRoot,
      attestedHeadBlock: BigInt(headNum),
      attestedHeadBlockHash: headBlk.hash,
    });
    const rcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).submitL1StateRootWithQuorum(
        targetBlkNum,
        targetBlk.hash,
        targetBlk.stateRoot,
        headNum,
        headBlk.hash,
        [sig]
      )
    ).wait();
    return Number(rcpt.gasUsed);
  }

  async function fundAndPrepareOrder(
    caseId: string,
    opts: { withCommit: boolean; minePolConf?: boolean }
  ): Promise<{
    tid: string;
    orderEpoch: bigint;
    commitEpoch: bigint;
    commitBlock: number;
    commitHash: string;
    ethGas: number;
  }> {
    const tid = ethers.id(caseId);
    const epochNow = BigInt(await registry.authorityEpoch());
    const authRcpt = await (
      await registry.authorizeOrder(tid, buyerAddr, sellerAddr, shareAmt, usdcAmt, 2)
    ).wait();
    let ethGas = Number(authRcpt.gasUsed);
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tid,
        sellerAddr,
        usdcAmt,
        2,
        epochNow
      )
    ).wait();

    let commitBlock = authRcpt.blockNumber;
    let commitHash = authRcpt.blockHash;
    let commitEpoch = epochNow;
    if (opts.withCommit) {
      const trRcpt = await (
        await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tid)
      ).wait();
      ethGas += Number(trRcpt.gasUsed);
      commitBlock = trRcpt.blockNumber;
      commitHash = trRcpt.blockHash;
      const rec = await fundShare.getTradeCommit(tid);
      commitEpoch = BigInt(rec.commitEpoch);
    }

    if (opts.minePolConf !== false) {
      await pol.eip1193.request({ method: "hardhat_mine", params: ["0x3"] });
    }
    return { tid, orderEpoch: epochNow, commitEpoch, commitBlock, commitHash, ethGas };
  }

  async function evaluateRuntime(
    order: TradeOrder,
    opts: {
      ethHead: number;
      polHead: number;
      injectOrderAuth?: boolean;
      orderBlk?: number;
      includeCommit?: boolean;
      commitEvtBlock?: number;
      commitEvtEpoch?: number;
      commitSigSigner?: ethers.Signer;
      includeDecision?: {
        decision: "COMMIT_AUTHORIZED" | "ABORT_FINAL" | "HOLD_REVIEW";
        epoch: number;
        block: number;
        issuerSigner?: ethers.Signer;
        witnessNonCommitSigner?: ethers.Signer | null;
        tamperUsdc?: bigint;
        tamperBuyer?: string;
        tamperTradeId?: string;
      };
      overridePolFundBlock?: number;
    }
  ): Promise<{ action: GuardAction; ruleId: string; summary: string }> {
    const store = new AuditEvidenceStore();
    store.recordAcceptedRules(acceptedRules);
    const monitor = new FinalityEventMonitor(acceptedRules);
    const verifier = new EvidenceVerifier(monitor, store, {
      issuerAddress: issuerAddr,
      checkpointWitnessAddress: guardAddr,
    });

    monitor.observeEvent({
      eventId: `rt-fund-${order.tradeId}`,
      origin: "POLYGON_POS",
      eventType: "ESCROW_FUNDED",
      tradeId: order.tradeId,
      authorityEpoch: order.orderEpoch,
      blockNumber: opts.overridePolFundBlock ?? 10,
      blockHash: ethers.id(`pol-blk-${order.tradeId}`),
      parentBlockHash: ethers.ZeroHash,
      payload: { usdcAmount: order.usdcAmount },
      timestampIso: new Date().toISOString(),
    });

    if (opts.injectOrderAuth !== false) {
      monitor.observeEvent({
        eventId: `rt-ord-${order.tradeId}`,
        origin: "ISSUER_REGISTRY",
        eventType: "ORDER_AUTHORIZED",
        tradeId: order.tradeId,
        authorityEpoch: order.orderEpoch,
        blockNumber: opts.orderBlk ?? 10,
        blockHash: ethers.id(`eth-ord-${order.tradeId}`),
        parentBlockHash: ethers.ZeroHash,
        payload: { eligibleAtOrder: true, policyId: order.policyId },
        timestampIso: new Date().toISOString(),
      });
    }

    if (opts.includeDecision) {
      const decCfg = opts.includeDecision;
      const decCode =
        decCfg.decision === "COMMIT_AUTHORIZED" ? 1 : decCfg.decision === "ABORT_FINAL" ? 2 : 0;
      const sigSigner = decCfg.issuerSigner ?? ethIssuer;
      const issuerSig = await sigSigner.signTypedData(domain, EIP712_DECISION_TYPES, {
        tradeId: ethers.id(decCfg.tamperTradeId ?? order.tradeId),
        buyer: decCfg.tamperBuyer ?? order.buyer,
        seller: order.seller,
        usdcAmount: decCfg.tamperUsdc ?? BigInt(order.usdcAmount),
        authorityEpoch: BigInt(decCfg.epoch),
        decision: decCode,
      });

      let ncSig: string | undefined;
      const blkHash = ethers.id(`eth-dec-blk-${decCfg.block}`);
      if (decCfg.decision === "ABORT_FINAL" && decCfg.witnessNonCommitSigner) {
        ncSig = await decCfg.witnessNonCommitSigner.signTypedData(domain, EIP712_NON_COMMIT_TYPES, {
          tradeId: ethers.id(order.tradeId),
          checkedBlock: BigInt(decCfg.block),
          checkedBlockHash: blkHash,
          committed: false,
        });
      }

      monitor.observeEvent({
        eventId: `rt-dec-${order.tradeId}`,
        origin: "ISSUER_REGISTRY",
        eventType: "ISSUER_DECISION_RECORDED",
        tradeId: decCfg.tamperTradeId ?? order.tradeId,
        authorityEpoch: decCfg.epoch,
        blockNumber: decCfg.block,
        blockHash: blkHash,
        parentBlockHash: ethers.ZeroHash,
        payload: {
          decision: decCfg.decision,
          issuerSig,
          nonCommitAttestationSig: ncSig,
          checkedBlock: ncSig ? decCfg.block : undefined,
          checkedBlockHash: ncSig ? blkHash : undefined,
          eip712Domain: domain,
        },
        timestampIso: new Date().toISOString(),
      });
    }

    if (opts.includeCommit) {
      const cBlk = opts.commitEvtBlock ?? 11;
      const cEpoch = opts.commitEvtEpoch ?? order.orderEpoch;
      const cHash = ethers.id(`eth-commit-blk-${cBlk}`);
      const cSig = opts.commitSigSigner
        ? await opts.commitSigSigner.signTypedData(domain, EIP712_COMMIT_TYPES, {
            tradeId: ethers.id(order.tradeId),
            commitEpoch: BigInt(cEpoch),
            commitBlock: BigInt(cBlk),
            commitBlockHash: cHash,
          })
        : undefined;
      monitor.observeEvent({
        eventId: `rt-commit-${order.tradeId}`,
        origin: "ETHEREUM",
        eventType: "SHARE_TRANSFER_COMMITTED",
        tradeId: order.tradeId,
        authorityEpoch: cEpoch,
        blockNumber: cBlk,
        blockHash: cHash,
        parentBlockHash: ethers.ZeroHash,
        payload: {
          commitAttestationSig: cSig,
          eip712Domain: domain,
        },
        timestampIso: new Date().toISOString(),
      });
    }

    monitor.advanceHead("ETHEREUM", opts.ethHead);
    monitor.advanceHead("POLYGON_POS", opts.polHead);

    const evidence = verifier.verifyForTrade(order);
    const guardDec = evaluateDecisionWithRules(evidence, acceptedRules);
    return {
      action: guardDec.action,
      ruleId: guardDec.ruleId,
      summary:
        evidence.rejectedReasons.length > 0
          ? evidence.rejectedReasons[0]
          : guardDec.reason,
    };
  }

  const rows: Rq2AblationRow[] = [];

  // 1. Control PAY (Complete Proof)
  {
    const id = "RQ2_CTRL_PAY_COMPLETE";
    const prep = await fundAndPrepareOrder(id, { withCommit: true });
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const syncGas = await anchorL1Checkpoint(prep.commitBlock);
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: prep.orderEpoch,
      decision: 1,
    });
    const commitSig = await polGuard.signTypedData(domain, EIP712_COMMIT_TYPES, {
      tradeId: prep.tid,
      commitEpoch: prep.commitEpoch,
      commitBlock: BigInt(prep.commitBlock),
      commitBlockHash: prep.commitHash,
    });
    const rcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithProof(
        prep.tid,
        prep.orderEpoch,
        prep.commitEpoch,
        BigInt(prep.commitBlock),
        prep.commitHash,
        ethers.id(id),
        issuerSig,
        commitSig
      )
    ).wait();
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 15,
      polHead: 15,
      includeCommit: true,
      commitEvtBlock: 11,
      commitEvtEpoch: 1,
      commitSigSigner: polGuard,
      includeDecision: { decision: "COMMIT_AUTHORIZED", epoch: 1, block: 10 },
    });
    rows.push({
      caseId: id,
      targetOutcome: "PAY",
      isControl: true,
      ablatedRequirement: "None (Complete Issuer + Witness + K_ETH)",
      onChainRejected: false,
      onChainEscrowState: state,
      onChainOutcomeReason: "PAID",
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: state === "PAID" && rt.action === "PAY_SELLER",
      ethGasUsed: prep.ethGas,
      polGasUsed: syncGas + Number(rcpt.gasUsed),
    });
  }

  // 2. Control REFUND (Complete Proof)
  {
    const id = "RQ2_CTRL_REFUND_COMPLETE";
    const prep = await fundAndPrepareOrder(id, { withCommit: false });
    const abortEpoch = prep.orderEpoch + 1n;
    const checkedBlk = await eth.ethersProvider.getBlockNumber();
    const checkedBlkObj = await eth.ethersProvider.getBlock(checkedBlk);
    const checkedHash = checkedBlkObj!.hash!;
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const syncGas = await anchorL1Checkpoint(checkedBlk);
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: abortEpoch,
      decision: 2,
    });
    const ncSig = await polGuard.signTypedData(domain, EIP712_NON_COMMIT_TYPES, {
      tradeId: prep.tid,
      checkedBlock: BigInt(checkedBlk),
      checkedBlockHash: checkedHash,
      committed: false,
    });
    const rcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).refundBuyerWithProof(
        prep.tid,
        abortEpoch,
        BigInt(checkedBlk),
        checkedHash,
        ethers.id(id),
        issuerSig,
        ncSig
      )
    ).wait();
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 15,
      polHead: 15,
      includeDecision: {
        decision: "ABORT_FINAL",
        epoch: 2,
        block: 11,
        witnessNonCommitSigner: polGuard,
      },
    });
    rows.push({
      caseId: id,
      targetOutcome: "REFUND",
      isControl: true,
      ablatedRequirement: "None (Complete ABORT + NonCommit + K_ETH)",
      onChainRejected: false,
      onChainEscrowState: state,
      onChainOutcomeReason: "REFUNDED",
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: state === "REFUNDED" && rt.action === "REFUND_BUYER",
      ethGasUsed: prep.ethGas,
      polGasUsed: syncGas + Number(rcpt.gasUsed),
    });
  }

  // Helper to run an on-chain PAY ablation against finalized committed L1 state
  async function runPayAblation(params: {
    caseId: string;
    ablatedRequirement: string;
    signDecision?: {
      epoch?: bigint;
      signer?: ethers.Signer;
      tradeIdOverride?: string;
      buyerOverride?: string;
      usdcOverride?: bigint;
      decisionCode?: number;
    };
    commitSigOverride?: string;
    skipAnchor?: boolean;
    runtimeOpts: Parameters<typeof evaluateRuntime>[1];
    runtimeOrderEpoch?: number;
  }) {
    const prep = await fundAndPrepareOrder(params.caseId, { withCommit: true });
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    if (!params.skipAnchor) {
      await anchorL1Checkpoint(prep.commitBlock);
    }
    const sd = params.signDecision ?? {};
    const dEpoch = sd.epoch ?? prep.orderEpoch;
    const issuerSig = await (sd.signer ?? ethIssuer).signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: sd.tradeIdOverride ?? prep.tid,
      buyer: sd.buyerOverride ?? buyerAddr,
      seller: sellerAddr,
      usdcAmount: sd.usdcOverride ?? usdcAmt,
      authorityEpoch: dEpoch,
      decision: sd.decisionCode ?? 1,
    });
    const commitSig =
      params.commitSigOverride ??
      (await polGuard.signTypedData(domain, EIP712_COMMIT_TYPES, {
        tradeId: prep.tid,
        commitEpoch: prep.commitEpoch,
        commitBlock: BigInt(prep.commitBlock),
        commitBlockHash: prep.commitHash,
      }));

    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithProof(
          prep.tid,
          dEpoch,
          prep.commitEpoch,
          BigInt(prep.commitBlock),
          prep.commitHash,
          ethers.id(params.caseId),
          issuerSig,
          commitSig
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }

    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(
      buildRuntimeOrder(
        params.caseId,
        buyerAddr,
        sellerAddr,
        usdcAmt,
        params.runtimeOrderEpoch ?? 1
      ),
      params.runtimeOpts
    );

    rows.push({
      caseId: params.caseId,
      targetOutcome: "PAY",
      isControl: false,
      ablatedRequirement: params.ablatedRequirement,
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 3. PAY Ablation: Omit witness commit attestation
  await runPayAblation({
    caseId: "RQ2_PAY_OMIT_WITNESS_ATTESTATION",
    ablatedRequirement: "Omit witness EthereumCommitAttestation",
    commitSigOverride: "0x",
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: { decision: "COMMIT_AUTHORIZED", epoch: 1, block: 10 },
    },
  });

  // 4. PAY Ablation: Forged issuer decision signature
  await runPayAblation({
    caseId: "RQ2_PAY_FORGE_ISSUER_SIG",
    ablatedRequirement: "Forged EIP-712 issuer decision sig",
    signDecision: { signer: polAttacker },
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: {
        decision: "COMMIT_AUTHORIZED",
        epoch: 1,
        block: 10,
        issuerSigner: polAttacker,
      },
    },
  });

  // 5. PAY Ablation: Stale authorityEpoch < orderEpoch
  {
    await (await registry.setEligibility(buyerAddr, true, "Bump epoch to 2")).wait();
    const prep = await fundAndPrepareOrder("RQ2_PAY_STALE_AUTHORITY_EPOCH", { withCommit: true });
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    await anchorL1Checkpoint(prep.commitBlock);
    const staleEpoch = prep.orderEpoch - 1n;
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: staleEpoch,
      decision: 1,
    });
    const commitSig = await polGuard.signTypedData(domain, EIP712_COMMIT_TYPES, {
      tradeId: prep.tid,
      commitEpoch: prep.commitEpoch,
      commitBlock: BigInt(prep.commitBlock),
      commitBlockHash: prep.commitHash,
    });
    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithProof(
          prep.tid,
          staleEpoch,
          prep.commitEpoch,
          BigInt(prep.commitBlock),
          prep.commitHash,
          ethers.id("RQ2_PAY_STALE_AUTHORITY_EPOCH"),
          issuerSig,
          commitSig
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(
      buildRuntimeOrder("RQ2_PAY_STALE_AUTHORITY_EPOCH", buyerAddr, sellerAddr, usdcAmt, 2),
      {
        ethHead: 15,
        polHead: 15,
        includeCommit: true,
        commitEvtEpoch: 1,
        commitSigSigner: polGuard,
        includeDecision: { decision: "COMMIT_AUTHORIZED", epoch: 1, block: 10 },
      }
    );
    rows.push({
      caseId: "RQ2_PAY_STALE_AUTHORITY_EPOCH",
      targetOutcome: "PAY",
      isControl: false,
      ablatedRequirement: "Stale authorityEpoch < orderEpoch replay",
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 6. PAY Ablation: Tamper usdcAmount in EIP-712 digest
  await runPayAblation({
    caseId: "RQ2_PAY_TAMPER_USDC_AMOUNT",
    ablatedRequirement: "Tamper usdcAmount in EIP-712 digest",
    signDecision: { usdcOverride: usdcAmt - 1n },
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: {
        decision: "COMMIT_AUTHORIZED",
        epoch: 1,
        block: 10,
        tamperUsdc: usdcAmt - 1n,
      },
    },
  });

  // 7. PAY Ablation: Tamper buyer address in EIP-712 digest
  await runPayAblation({
    caseId: "RQ2_PAY_TAMPER_BUYER_ADDR",
    ablatedRequirement: "Tamper buyer address in EIP-712 digest",
    signDecision: { buyerOverride: attackerAddr },
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: {
        decision: "COMMIT_AUTHORIZED",
        epoch: 1,
        block: 10,
        tamperBuyer: attackerAddr,
      },
    },
  });

  // 8. PAY Ablation: Tamper tradeId in EIP-712 digest (cross-trade replay)
  await runPayAblation({
    caseId: "RQ2_PAY_TAMPER_TRADE_ID",
    ablatedRequirement: "Replay EIP-712 digest with wrong tradeId",
    signDecision: { tradeIdOverride: ethers.id("OTHER-TRADE-999") },
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: {
        decision: "COMMIT_AUTHORIZED",
        epoch: 1,
        block: 10,
        tamperTradeId: "OTHER-TRADE-999",
      },
    },
  });

  // 9. PAY Ablation: Submit unfinalized L1 header (depth = 2 < K_ETH = 3)
  {
    const id = "RQ2_PAY_UNFINALIZED_L1_HEADER";
    const prep = await fundAndPrepareOrder(id, { withCommit: true });
    // Advance only 1 L1 block (total 2 confirmations < K_ETH = 3)
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x1"] });
    const blkB = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(prep.commitBlock), false],
    });
    const blkB1 = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(prep.commitBlock + 1), false],
    });
    const rlpB = encodeEthereumRlpHeader(blkB);
    const rlpB1 = encodeEthereumRlpHeader(blkB1);
    const beaconProofShort = await generateCompiledCircomBeaconProof({
      syncCommitteeRoot: commRoot,
      committeeMemberKeys: beaconComm.committeeMemberKeys,
      attestedHeadHash: blkB1.hash,
      targetBlockHash: blkB.hash,
      attestedHeadBlock: BigInt(prep.commitBlock + 1),
      targetBlockNumber: BigInt(prep.commitBlock),
      workspaceRoot: root,
    });
    let lcReason = "";
    try {
      await (
        await (lightClient.connect(polRelayer) as ethers.Contract).submitBeaconFinalizedHeaderChain(
          [rlpB, rlpB1],
          0,
          beaconProofShort.a,
          beaconProofShort.b,
          beaconProofShort.c
        )
      ).wait();
    } catch (err) {
      lcReason = extractRevertReason(err, lightClient.interface);
    }

    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: prep.orderEpoch,
      decision: 1,
    });
    const commitSig = await polGuard.signTypedData(domain, EIP712_COMMIT_TYPES, {
      tradeId: prep.tid,
      commitEpoch: prep.commitEpoch,
      commitBlock: BigInt(prep.commitBlock),
      commitBlockHash: prep.commitHash,
    });
    let payReverted = false;
    let payReason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithProof(
          prep.tid,
          prep.orderEpoch,
          prep.commitEpoch,
          BigInt(prep.commitBlock),
          prep.commitHash,
          ethers.id(id),
          issuerSig,
          commitSig
        )
      ).wait();
    } catch (err) {
      payReverted = true;
      payReason = `${lcReason} | ${extractRevertReason(err, escrow.interface)}`;
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 12, // block 11 has conf=2 < 3
      polHead: 15,
      includeCommit: true,
      commitEvtBlock: 11,
      commitSigSigner: polGuard,
      includeDecision: { decision: "COMMIT_AUTHORIZED", epoch: 1, block: 10 },
    });
    rows.push({
      caseId: id,
      targetOutcome: "PAY",
      isControl: false,
      ablatedRequirement: "Unfinalized L1 header (depth 2 < K_ETH=3)",
      onChainRejected: payReverted && lcReason.length > 0,
      onChainEscrowState: state,
      onChainOutcomeReason: payReason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: payReverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 10. REFUND Ablation: Omit witness non-commit attestation on post-commit ABORT_FINAL
  {
    const id = "RQ2_REFUND_OMIT_NONCOMMIT_ATTESTATION";
    const prep = await fundAndPrepareOrder(id, { withCommit: true });
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    await anchorL1Checkpoint(prep.commitBlock);
    const abortEpoch = prep.commitEpoch + 1n;
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: abortEpoch,
      decision: 2,
    });
    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).refundBuyerWithProof(
          prep.tid,
          abortEpoch,
          BigInt(prep.commitBlock),
          prep.commitHash,
          ethers.id(id),
          issuerSig,
          "0x"
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 15,
      polHead: 15,
      includeCommit: true,
      commitEvtBlock: 11,
      commitSigSigner: polGuard,
      includeDecision: {
        decision: "ABORT_FINAL",
        epoch: 2,
        block: 12,
        witnessNonCommitSigner: polAttacker,
      },
    });
    // Under Policy C, a post-commit abort NEVER refunds (runtime pays or holds, never REFUND_BUYER)
    rows.push({
      caseId: id,
      targetOutcome: "REFUND",
      isControl: false,
      ablatedRequirement: "Omit/forge witness non-commit attestation on abort",
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action !== "REFUND_BUYER",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 11. REFUND Ablation: Omit MPT non-inclusion proof on timeout refund
  {
    const id = "RQ2_REFUND_OMIT_MPT_EXCLUSION";
    const prep = await fundAndPrepareOrder(id, { withCommit: false });
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const blkNum = await eth.ethersProvider.getBlockNumber();
    await pol.eip1193.request({ method: "hardhat_mine", params: ["0x14"] });
    await anchorL1Checkpoint(blkNum - 2);
    await (
      await (escrow.connect(polRelayer) as ethers.Contract).escalateHoldTimeout(prep.tid)
    ).wait();
    const acctProofRes = await eth.eip1193.request({
      method: "eth_getProof",
      params: [fundShareAddr, [], ethers.toQuantity(blkNum - 2)],
    });
    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polDeployer) as ethers.Contract).refundBuyerWithMptExclusionProof(
          prep.tid,
          prep.orderEpoch,
          blkNum - 2,
          ethers.id(id),
          acctProofRes.accountProof,
          []
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 15,
      polHead: 35,
      includeCommit: true,
      commitEvtBlock: 11,
      commitSigSigner: polGuard,
      includeDecision: { decision: "ABORT_FINAL", epoch: 2, block: 12, witnessNonCommitSigner: null },
    });
    rows.push({
      caseId: id,
      targetOutcome: "REFUND",
      isControl: false,
      ablatedRequirement: "Omit L1 MPT exclusion proof on timeout abort",
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action !== "REFUND_BUYER",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 12. REFUND Ablation: Stale abortEpoch < orderEpoch
  {
    const id = "RQ2_REFUND_STALE_ABORT_EPOCH";
    const prep = await fundAndPrepareOrder(id, { withCommit: false });
    const blkNum = await eth.ethersProvider.getBlockNumber();
    const blkObj = await eth.ethersProvider.getBlock(blkNum);
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    await anchorL1Checkpoint(blkNum);
    const staleAbort = prep.orderEpoch - 1n;
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: staleAbort,
      decision: 2,
    });
    const ncSig = await polGuard.signTypedData(domain, EIP712_NON_COMMIT_TYPES, {
      tradeId: prep.tid,
      checkedBlock: BigInt(blkNum),
      checkedBlockHash: blkObj!.hash!,
      committed: false,
    });
    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).refundBuyerWithProof(
          prep.tid,
          staleAbort,
          BigInt(blkNum),
          blkObj!.hash!,
          ethers.id(id),
          issuerSig,
          ncSig
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 2), {
      ethHead: 15,
      polHead: 15,
      includeDecision: {
        decision: "ABORT_FINAL",
        epoch: 1,
        block: 11,
        witnessNonCommitSigner: polGuard,
      },
    });
    rows.push({
      caseId: id,
      targetOutcome: "REFUND",
      isControl: false,
      ablatedRequirement: "Stale abortEpoch < orderEpoch on REFUND",
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 13. REFUND Ablation: Unfinalized checkedBlock (not anchored at K_ETH = 3)
  {
    const id = "RQ2_REFUND_UNFINALIZED_CHECKED_BLOCK";
    const prep = await fundAndPrepareOrder(id, { withCommit: false });
    const unfinBlk = await eth.ethersProvider.getBlockNumber();
    const unfinHash = (await eth.ethersProvider.getBlock(unfinBlk))!.hash!;
    const abortEpoch = prep.orderEpoch + 1n;
    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: prep.tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: abortEpoch,
      decision: 2,
    });
    const ncSig = await polGuard.signTypedData(domain, EIP712_NON_COMMIT_TYPES, {
      tradeId: prep.tid,
      checkedBlock: BigInt(unfinBlk),
      checkedBlockHash: unfinHash,
      committed: false,
    });
    let reverted = false;
    let reason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).refundBuyerWithProof(
          prep.tid,
          abortEpoch,
          BigInt(unfinBlk),
          unfinHash,
          ethers.id(id),
          issuerSig,
          ncSig
        )
      ).wait();
    } catch (err) {
      reverted = true;
      reason = extractRevertReason(err, escrow.interface);
    }
    const state = await readEscrowState(prep.tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 12, // block 11 has conf=2 < 3
      polHead: 15,
      includeDecision: {
        decision: "ABORT_FINAL",
        epoch: 2,
        block: 11,
        witnessNonCommitSigner: polGuard,
      },
    });
    rows.push({
      caseId: id,
      targetOutcome: "REFUND",
      isControl: false,
      ablatedRequirement: "Unfinalized L1 checkedBlock (< K_ETH=3)",
      onChainRejected: reverted,
      onChainEscrowState: state,
      onChainOutcomeReason: reason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: reverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: prep.ethGas,
      polGasUsed: 0,
    });
  }

  // 14. HOLD Ablation: Issuer HOLD_REVIEW (decision=0) blocked on PAY/REFUND
  await runPayAblation({
    caseId: "RQ2_HOLD_ISSUER_HOLD_DECISION",
    ablatedRequirement: "Issuer decision=HOLD_REVIEW (0) submitted for PAY",
    signDecision: { decisionCode: 0 },
    runtimeOpts: {
      ethHead: 15,
      polHead: 15,
      includeCommit: false,
      includeDecision: { decision: "HOLD_REVIEW", epoch: 2, block: 11 },
    },
  });
  rows[rows.length - 1].targetOutcome = "HOLD";

  // 15. HOLD Ablation: Premature hold escalation (< holdTimeoutBlocks=20) & K_POL lag (< 3)
  {
    const id = "RQ2_HOLD_PREMATURE_TIMEOUT_OR_POL_LAG";
    const tid = ethers.id(id);
    const epochNow = BigInt(await registry.authorityEpoch());
    const authRcpt = await (
      await registry.authorizeOrder(tid, buyerAddr, sellerAddr, shareAmt, usdcAmt, 2)
    ).wait();
    const trRcpt = await (
      await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tid)
    ).wait();
    const commitEpoch = BigInt((await fundShare.getTradeCommit(tid)).commitEpoch);
    const commitBlock = trRcpt.blockNumber;
    const commitHash = trRcpt.blockHash;
    const ethGas = Number(authRcpt.gasUsed) + Number(trRcpt.gasUsed);
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    // Anchor finalized L1 checkpoint BEFORE Polygon fundEscrow so fundEscrow sits strictly at conf < 3 (K_POL)
    await anchorL1Checkpoint(commitBlock);
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tid,
        sellerAddr,
        usdcAmt,
        2,
        epochNow
      )
    ).wait();

    let escReason = "";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).escalateHoldTimeout(tid)
      ).wait();
    } catch (err) {
      escReason = extractRevertReason(err, escrow.interface);
    }

    const issuerSig = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: tid,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: epochNow,
      decision: 1,
    });
    const commitSig = await polGuard.signTypedData(domain, EIP712_COMMIT_TYPES, {
      tradeId: tid,
      commitEpoch,
      commitBlock: BigInt(commitBlock),
      commitBlockHash: commitHash,
    });
    let lagReverted = false;
    let lagReason = "UNEXPECTED_PASS";
    try {
      await (
        await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithProof(
          tid,
          epochNow,
          commitEpoch,
          BigInt(commitBlock),
          commitHash,
          ethers.id(id),
          issuerSig,
          commitSig
        )
      ).wait();
    } catch (err) {
      lagReverted = true;
      lagReason = `${escReason} | ${extractRevertReason(err, escrow.interface)}`;
    }
    const state = await readEscrowState(tid);
    const rt = await evaluateRuntime(buildRuntimeOrder(id, buyerAddr, sellerAddr, usdcAmt, 1), {
      ethHead: 15,
      polHead: 11, // pol funding block 10 has conf=2 < K_POL=3
      overridePolFundBlock: 10,
      includeCommit: true,
      commitEvtBlock: 11,
      commitSigSigner: polGuard,
      includeDecision: { decision: "COMMIT_AUTHORIZED", epoch: 1, block: 10 },
    });
    rows.push({
      caseId: id,
      targetOutcome: "HOLD",
      isControl: false,
      ablatedRequirement: "Premature hold escalation (<20 blk) & K_POL (<3)",
      onChainRejected: lagReverted && escReason.length > 0,
      onChainEscrowState: state,
      onChainOutcomeReason: lagReason,
      runtimeAction: rt.action,
      runtimeRuleId: rt.ruleId,
      runtimeRejectionSummary: rt.summary,
      safetyPreserved: lagReverted && state === "HELD" && rt.action === "HOLD_REVIEW",
      ethGasUsed: ethGas,
      polGasUsed: 0,
    });
  }

  const ablated = rows.filter((r) => !r.isControl);
  const controls = rows.filter((r) => r.isControl);
  const onChainRejectedCount = ablated.filter((r) => r.onChainRejected && r.onChainEscrowState === "HELD").length;
  const runtimeSafeHoldCount = ablated.filter((r) => r.safetyPreserved).length;
  const ci = wilsonCi95(onChainRejectedCount, ablated.length, 4);

  return {
    generatedAtIso: new Date().toISOString(),
    totalCases: rows.length,
    controlCases: controls.length,
    ablatedCases: ablated.length,
    onChainRejectedCount,
    runtimeSafeHoldCount,
    ablationRejectionRate: ci.rate,
    ablationRejectionCi95Low: ci.ci95Low,
    ablationRejectionCi95High: ci.ci95High,
    rows,
  };
}
