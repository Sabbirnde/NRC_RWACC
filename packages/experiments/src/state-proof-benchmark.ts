import { ethers } from "ethers";
import { resolveWorkspaceRoot } from "@rwa/shared";
import {
  buildMainnetBlsAttestation512,
  computeTradeCommitSlots,
  createIndependentEvmProvider,
  deriveBeaconSyncCommittee,
  deriveMainnetBlsSyncCommittee512,
  EIP712_COMMIT_TYPES,
  EIP712_DECISION_TYPES,
  EIP712_POSEIDON_ROOT_TYPES,
  EIP712_STATE_ROOT_TYPES,
  extractEthereumHeaderChain,
  extractEthereumMptCommitProof,
  generateCompiledCircomBeaconProof,
  generateCompiledCircomStateProof,
  loadCompiledZkCircuitManifest,
  loadContractArtifact,
  type L1CommitLeafInput,
} from "@rwa/runtime";

export type StateProofMechanismId =
  | "GUARD_RELAYED"
  | "WITNESS_QUORUM_1_OF_1"
  | "WITNESS_QUORUM_2_OF_3"
  | "WITNESS_QUORUM_5_OF_7"
  | "L1_MPT_STORAGE_PROOF"
  | "L1_MPT_EXCLUSION_REFUND"
  | "L1_ZK_SNARK_BN254"
  | "L1_BEACON_ZK_AND_MPT"
  | "L1_BEACON_BLS12381_AND_MPT";

export interface StateProofBenchmarkRow {
  mechanismId: StateProofMechanismId;
  label: string;
  trustModel: string;
  headerSyncGas: number;
  verifySettleGas: number;
  totalSingleTxGas: number;
  amortizedBatch4Gas: number;
  amortizedBatch16Gas: number;
  calldataBytes: number;
  mptAccountNodes: number | null;
  mptStorageNodes: number | null;
  proverSourceNote: string;
}

export interface StateProofBenchmarkSuiteResult {
  generatedAtIso: string;
  seededL1TrieTrades: number;
  witnessHeaderCommittee: string;
  zkDeployGas: number;
  zkVkSetupGas: number;
  rows: StateProofBenchmarkRow[];
}

function hexByteLength(hex: string): number {
  return hex.startsWith("0x") ? (hex.length - 2) / 2 : hex.length / 2;
}

export async function runStateProofBenchmark(
  seededL1TrieTrades = 16
): Promise<StateProofBenchmarkSuiteResult> {
  const root = resolveWorkspaceRoot();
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

  const issuerAddr = await ethIssuer.getAddress();
  const buyerAddr = await ethBuyer.getAddress();
  const sellerAddr = await ethSeller.getAddress();
  const guardAddr = await polGuard.getAddress();
  const deployerAddr = await polDeployer.getAddress();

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
  ).deploy(
    "Tokenized US Treasury Fund",
    "tUSTB",
    issuerAddr,
    await registry.getAddress()
  )) as ethers.Contract;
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

  const zkVerifier = (await new ethers.ContractFactory(
    zkArt.abi,
    zkArt.bytecode,
    polDeployer
  ).deploy()) as ethers.Contract;
  const zkDepRcpt = await zkVerifier.deploymentTransaction()?.wait();
  const zkDeployGas = Number(zkDepRcpt?.gasUsed ?? 0n);
  await zkVerifier.waitForDeployment();

  const zkManifest = loadCompiledZkCircuitManifest(root);
  const zkEvmVk = zkManifest.circuits.l1StateInclusion.evmVk;
  const vkRcpt = await (
    await zkVerifier.setVerifyingKey(
      zkEvmVk.alpha1.map((x) => BigInt(x)),
      zkEvmVk.beta2.map((r) => r.map((x) => BigInt(x))),
      zkEvmVk.gamma2.map((r) => r.map((x) => BigInt(x))),
      zkEvmVk.delta2.map((r) => r.map((x) => BigInt(x))),
      zkEvmVk.ic.map((pt) => pt.map((x) => BigInt(x)))
    )
  ).wait();
  const zkVkSetupGas = Number(vkRcpt.gasUsed);

  const fundShareAddr = await fundShare.getAddress();
  const escrowAddr = await escrow.getAddress();
  await (
    await escrow.setL1ProofConfig(fundShareAddr, 7, await zkVerifier.getAddress())
  ).wait();
  await (await escrow.setCustodianConfig(deployerAddr, 20)).wait();

  const shareUnit = ethers.parseUnits("10", 18);
  const usdcUnit = ethers.parseUnits("10000", 6);

  await (await fundShare.mint(sellerAddr, ethers.parseUnits("5000", 18))).wait();
  await (await registry.setEligibility(buyerAddr, true, "Benchmark KYC")).wait();
  await (await usdc.mint(buyerAddr, ethers.parseUnits("5000000", 6))).wait();
  await (
    await (usdc.connect(polBuyer) as ethers.Contract).approve(
      escrowAddr,
      ethers.parseUnits("5000000", 6)
    )
  ).wait();

  // Populate TokenizedFundShare storage trie with multiple tradeCommits slots so MPT proofs
  // traverse genuine multi-level branch & extension nodes rather than a 1-leaf trie.
  const seededCommits: Array<{ tradeIdBytes32: string; commitEpoch: bigint; blockNumber: bigint }> = [];
  for (let s = 0; s < seededL1TrieTrades; s++) {
    const seedId = ethers.id(`E9-SEED-TRIE-${s}`);
    await (
      await registry.authorizeOrder(seedId, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
    ).wait();
    const txSeed = await (
      await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(seedId)
    ).wait();
    const recSeed = await fundShare.getTradeCommit(seedId);
    seededCommits.push({
      tradeIdBytes32: seedId,
      commitEpoch: BigInt(recSeed.commitEpoch),
      blockNumber: BigInt(txSeed.blockNumber),
    });
  }

  // Committee signers 5..11 sorted deterministically when taking subset of t signers
  const committeeSigners: ethers.Signer[] = [];
  const committeeAddrs: string[] = [];
  for (let idx = 5; idx < 12; idx++) {
    const sig = await pol.ethersProvider.getSigner(idx);
    committeeSigners.push(sig);
    committeeAddrs.push(await sig.getAddress());
  }

  async function sortSubset(subset: ethers.Signer[], t: number): Promise<ethers.Signer[]> {
    const pairs = await Promise.all(
      subset.slice(0, t).map(async (s) => ({
        s,
        a: (await s.getAddress()).toLowerCase(),
      }))
    );
    pairs.sort((x, y) => (x.a < y.a ? -1 : 1));
    return pairs.map((p) => p.s);
  }

  const domain = {
    name: "RWACrossChainSettlementEscrow",
    version: "1",
    chainId: 31338,
    verifyingContract: escrowAddr,
  };

  const rows: StateProofBenchmarkRow[] = [];

  // 1. Guard Relayed Baseline
  {
    const tid = ethers.id("E9-GUARD");
    const epoch = Number(await registry.authorityEpoch());
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tid,
        sellerAddr,
        usdcUnit,
        2,
        BigInt(epoch)
      )
    ).wait();
    const evGuard = ethers.id("e9-ev-guard");
    const populatedGuard = await (
      escrow.connect(polGuard) as ethers.Contract
    ).paySeller.populateTransaction(tid, BigInt(epoch), evGuard);
    const tx = await (
      await (escrow.connect(polGuard) as ethers.Contract).paySeller(
        tid,
        BigInt(epoch),
        evGuard
      )
    ).wait();
    rows.push({
      mechanismId: "GUARD_RELAYED",
      label: "Off-Chain Guard Relayed",
      trustModel: "Single Trusted Guard EOAs",
      headerSyncGas: 0,
      verifySettleGas: Number(tx.gasUsed),
      totalSingleTxGas: Number(tx.gasUsed),
      amortizedBatch4Gas: Number(tx.gasUsed),
      amortizedBatch16Gas: Number(tx.gasUsed),
      calldataBytes: hexByteLength(populatedGuard.data),
      mptAccountNodes: null,
      mptStorageNodes: null,
      proverSourceNote: "No cryptographic L1 state verification on Polygon PoS.",
    });
  }

  // 2-4. Witness Quorums: 1-of-1, 2-of-3 CFT, 5-of-7 BFT
  const witnessConfigs: Array<{
    id: StateProofMechanismId;
    label: string;
    n: number;
    t: number;
    trustModel: string;
  }> = [
    {
      id: "WITNESS_QUORUM_1_OF_1",
      label: "Witness Quorum (1-of-1)",
      n: 1,
      t: 1,
      trustModel: "1 Trusted Issuer + 1 Witness",
    },
    {
      id: "WITNESS_QUORUM_2_OF_3",
      label: "Witness Quorum (2-of-3 CFT)",
      n: 3,
      t: 2,
      trustModel: "t=2/3 Issuer & Witness ECDSA",
    },
    {
      id: "WITNESS_QUORUM_5_OF_7",
      label: "Witness Quorum (5-of-7 BFT)",
      n: 7,
      t: 5,
      trustModel: "t=5/7 Issuer & Witness ECDSA",
    },
  ];

  for (let wIdx = 0; wIdx < witnessConfigs.length; wIdx++) {
    const cfg = witnessConfigs[wIdx];
    await (
      await escrow.setIssuerCommittee(committeeAddrs.slice(0, cfg.n), cfg.t)
    ).wait();
    await (
      await escrow.setWitnessCommittee(committeeAddrs.slice(0, cfg.n), cfg.t)
    ).wait();
    const active = await sortSubset(committeeSigners.slice(0, cfg.n), cfg.t);

    const tid = ethers.id(`E9-${cfg.id}`);
    const epoch = BigInt(await registry.authorityEpoch());
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tid,
        sellerAddr,
        usdcUnit,
        2,
        epoch
      )
    ).wait();

    const commitBlock = 400n + BigInt(wIdx);
    const commitHash = ethers.id(`e9-commit-${cfg.id}`);
    const evHash = ethers.id(`e9-ev-${cfg.id}`);
    const ckptSigs = await Promise.all(
      active.map((s) =>
        s.signTypedData(domain, EIP712_STATE_ROOT_TYPES, {
          ethBlockNumber: commitBlock,
          blockHash: commitHash,
          stateRoot: ethers.id(`e9-root-${cfg.id}`),
          attestedHeadBlock: commitBlock + 2n,
          attestedHeadBlockHash: ethers.id(`e9-head-${cfg.id}`),
        })
      )
    );
    await (
      await (escrow.connect(polRelayer) as ethers.Contract).submitL1StateRootWithQuorum(
        commitBlock,
        commitHash,
        ethers.id(`e9-root-${cfg.id}`),
        commitBlock + 2n,
        ethers.id(`e9-head-${cfg.id}`),
        ckptSigs
      )
    ).wait();
    const issuerSigs = await Promise.all(
      active.map((s) =>
        s.signTypedData(domain, EIP712_DECISION_TYPES, {
          tradeId: tid,
          buyer: buyerAddr,
          seller: sellerAddr,
          usdcAmount: usdcUnit,
          authorityEpoch: epoch,
          decision: 1,
        })
      )
    );
    const witnessSigs = await Promise.all(
      active.map((s) =>
        s.signTypedData(domain, EIP712_COMMIT_TYPES, {
          tradeId: tid,
          commitEpoch: epoch,
          commitBlock,
          commitBlockHash: commitHash,
        })
      )
    );

    const populated = await (
      escrow.connect(polRelayer) as ethers.Contract
    ).paySellerWithQuorum.populateTransaction(
      tid,
      epoch,
      epoch,
      commitBlock,
      commitHash,
      evHash,
      issuerSigs,
      witnessSigs
    );
    const txRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithQuorum(
        tid,
        epoch,
        epoch,
        commitBlock,
        commitHash,
        evHash,
        issuerSigs,
        witnessSigs
      )
    ).wait();
    const gas = Number(txRcpt.gasUsed);
    rows.push({
      mechanismId: cfg.id,
      label: cfg.label,
      trustModel: cfg.trustModel,
      headerSyncGas: 0,
      verifySettleGas: gas,
      totalSingleTxGas: gas,
      amortizedBatch4Gas: gas,
      amortizedBatch16Gas: gas,
      calldataBytes: hexByteLength(populated.data),
      mptAccountNodes: null,
      mptStorageNodes: null,
      proverSourceNote: `Live ${cfg.t}-of-${cfg.n} dual ECDSA quorum verification.`,
    });
  }

  // Configure 1-of-1 issuer signer + 2-of-3 witness L1 state-root oracle for MPT & ZK modes
  await (await escrow.setIssuerCommittee([issuerAddr], 1)).wait();
  await (await escrow.setWitnessCommittee(committeeAddrs.slice(0, 3), 2)).wait();
  const rootWitnesses = await sortSubset(committeeSigners.slice(0, 3), 2);

  // Execute live Ethereum share commit for MPT benchmark
  const tidMpt = ethers.id("E9-L1-MPT-PAY");
  const epochMpt = BigInt(await registry.authorityEpoch());
  await (
    await registry.authorizeOrder(tidMpt, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
  ).wait();
  await (
    await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
      tidMpt,
      sellerAddr,
      usdcUnit,
      2,
      epochMpt
    )
  ).wait();
  const commitMptTx = await (
    await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tidMpt)
  ).wait();
  const mptBlockNum = commitMptTx.blockNumber;
  // Mine 2 additional L1 blocks so K_ETH = 3 finality depth is verified on-chain
  await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
  const mptBlk = await eth.eip1193.request({
    method: "eth_getBlockByNumber",
    params: [ethers.toQuantity(mptBlockNum), false],
  });
  const headBlkNum = mptBlockNum + 2;
  const headBlk = await eth.eip1193.request({
    method: "eth_getBlockByNumber",
    params: [ethers.toQuantity(headBlkNum), false],
  });
  const mptBundle = await extractEthereumMptCommitProof(
    eth.eip1193,
    fundShareAddr,
    tidMpt,
    mptBlockNum,
    7
  );

  const rootSigs = await Promise.all(
    rootWitnesses.map((s) =>
      s.signTypedData(domain, EIP712_STATE_ROOT_TYPES, {
        ethBlockNumber: BigInt(mptBlockNum),
        blockHash: mptBlk.hash,
        stateRoot: mptBundle.stateRoot,
        attestedHeadBlock: BigInt(headBlkNum),
        attestedHeadBlockHash: headBlk.hash,
      })
    )
  );
  const rootRcpt = await (
    await (escrow.connect(polRelayer) as ethers.Contract).submitL1StateRootWithQuorum(
      mptBlockNum,
      mptBlk.hash,
      mptBundle.stateRoot,
      headBlkNum,
      headBlk.hash,
      rootSigs
    )
  ).wait();
  const headerSyncGas = Number(rootRcpt.gasUsed);

  const issuerSigMpt = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
    tradeId: tidMpt,
    buyer: buyerAddr,
    seller: sellerAddr,
    usdcAmount: usdcUnit,
    authorityEpoch: epochMpt,
    decision: 1,
  });

  // 5. Real L1 MPT Storage Proof (Account + committed + commitEpoch slots)
  {
    const evHash = ethers.id("e9-ev-mpt");
    const populatedMpt = await (
      escrow.connect(polRelayer) as ethers.Contract
    ).paySellerWithMptProof.populateTransaction(
      tidMpt,
      epochMpt,
      evHash,
      [issuerSigMpt],
      {
        ethBlockNumber: BigInt(mptBlockNum),
        accountProof: mptBundle.accountProof,
        committedSlotProof: mptBundle.committedSlotProof,
        commitEpochSlotProof: mptBundle.commitEpochSlotProof,
      }
    );
    const mptPayRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithMptProof(
        tidMpt,
        epochMpt,
        evHash,
        [issuerSigMpt],
        {
          ethBlockNumber: BigInt(mptBlockNum),
          accountProof: mptBundle.accountProof,
          committedSlotProof: mptBundle.committedSlotProof,
          commitEpochSlotProof: mptBundle.commitEpochSlotProof,
        }
      )
    ).wait();
    const verifyGas = Number(mptPayRcpt.gasUsed);
    rows.push({
      mechanismId: "L1_MPT_STORAGE_PROOF",
      label: "L1 EIP-1186 MPT Proof",
      trustModel: "Synced L1 stateRoot + Permissionless RLP Trie",
      headerSyncGas,
      verifySettleGas: verifyGas,
      totalSingleTxGas: headerSyncGas + verifyGas,
      amortizedBatch4Gas: Math.round(headerSyncGas / 4) + verifyGas,
      amortizedBatch16Gas: Math.round(headerSyncGas / 16) + verifyGas,
      calldataBytes: hexByteLength(populatedMpt.data),
      mptAccountNodes: mptBundle.accountProof.length,
      mptStorageNodes:
        mptBundle.committedSlotProof.length + mptBundle.commitEpochSlotProof.length,
      proverSourceNote: `Live eth_getProof (${mptBundle.accountProof.length} acct + ${mptBundle.committedSlotProof.length}/${mptBundle.commitEpochSlotProof.length} storage RLP nodes after ${seededL1TrieTrades} commits).`,
    });
  }

  // 6. L1 MPT Exclusion Proof Refund (Custodian Timeout Recovery)
  {
    const tidExcl = ethers.id("E9-L1-MPT-EXCL");
    await (
      await registry.authorizeOrder(tidExcl, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
    ).wait();
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tidExcl,
        sellerAddr,
        usdcUnit,
        2,
        epochMpt
      )
    ).wait();
    await pol.eip1193.request({ method: "hardhat_mine", params: ["0x14"] });
    await (
      await (escrow.connect(polRelayer) as ethers.Contract).escalateHoldTimeout(tidExcl)
    ).wait();

    const { committedSlot } = computeTradeCommitSlots(tidExcl, 7);
    const exclRaw = await eth.eip1193.request({
      method: "eth_getProof",
      params: [fundShareAddr, [committedSlot], ethers.toQuantity(mptBlockNum)],
    });
    const evHashExcl = ethers.id("e9-ev-mpt-excl");
    const populatedExcl = await (
      escrow.connect(polDeployer) as ethers.Contract
    ).refundBuyerWithMptExclusionProof.populateTransaction(
      tidExcl,
      epochMpt,
      mptBlockNum,
      evHashExcl,
      exclRaw.accountProof,
      exclRaw.storageProof[0].proof
    );
    const exclRcpt = await (
      await (escrow.connect(polDeployer) as ethers.Contract).refundBuyerWithMptExclusionProof(
        tidExcl,
        epochMpt,
        mptBlockNum,
        evHashExcl,
        exclRaw.accountProof,
        exclRaw.storageProof[0].proof
      )
    ).wait();
    const exclGas = Number(exclRcpt.gasUsed);
    rows.push({
      mechanismId: "L1_MPT_EXCLUSION_REFUND",
      label: "L1 MPT Exclusion Refund",
      trustModel: "Custodian + L1 MPT Non-Inclusion",
      headerSyncGas,
      verifySettleGas: exclGas,
      totalSingleTxGas: headerSyncGas + exclGas,
      amortizedBatch4Gas: Math.round(headerSyncGas / 4) + exclGas,
      amortizedBatch16Gas: Math.round(headerSyncGas / 16) + exclGas,
      calldataBytes: hexByteLength(populatedExcl.data),
      mptAccountNodes: exclRaw.accountProof.length,
      mptStorageNodes: exclRaw.storageProof[0].proof.length,
      proverSourceNote: "Live eth_getProof non-inclusion proof confirming non-commit prior to refund.",
    });
  }

  // 7. Compiled Circom 2 + snarkjs BN254 Groth16 State-Inclusion Proof Benchmark
  {
    const tidZk = ethers.id("E9-L1-ZK-PAY");
    const epochZk = BigInt(await registry.authorityEpoch());
    await (
      await registry.authorizeOrder(tidZk, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
    ).wait();
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tidZk,
        sellerAddr,
        usdcUnit,
        2,
        epochZk
      )
    ).wait();
    const commitZkTx = await (
      await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tidZk)
    ).wait();
    const zkBlockNum = commitZkTx.blockNumber;
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const zkBlk = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(zkBlockNum), false],
    });
    const zkHeadNum = zkBlockNum + 2;
    const zkHeadBlk = await eth.eip1193.request({
      method: "eth_getBlockByNumber",
      params: [ethers.toQuantity(zkHeadNum), false],
    });
    const recZk = await fundShare.getTradeCommit(tidZk);
    const l1Leaves: L1CommitLeafInput[] = [
      ...seededCommits,
      {
        tradeIdBytes32: tidZk,
        commitEpoch: BigInt(recZk.commitEpoch),
        blockNumber: BigInt(zkBlockNum),
      },
    ].map((c) => ({
      stateRoot: zkBlk.stateRoot,
      ethFundShareAddress: fundShareAddr,
      storageSlotIndex: 7,
      tradeIdBytes32: c.tradeIdBytes32,
      commitEpoch: c.commitEpoch,
      committed: 1n,
      blockNumber: c.blockNumber,
    }));

    const zkBundle = await generateCompiledCircomStateProof({
      entries: l1Leaves,
      targetIndex: l1Leaves.length - 1,
      workspaceRoot: root,
    });
    const zkRootSigs = await Promise.all(
      rootWitnesses.map((s) =>
        s.signTypedData(domain, EIP712_POSEIDON_ROOT_TYPES, {
          ethBlockNumber: BigInt(zkBlockNum),
          blockHash: zkBlk.hash,
          stateRoot: zkBlk.stateRoot,
          poseidonStateRoot: zkBundle.poseidonStateRootBytes32,
          attestedHeadBlock: BigInt(zkHeadNum),
          attestedHeadBlockHash: zkHeadBlk.hash,
        })
      )
    );
    const zkRootRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).submitL1PoseidonRootWithQuorum(
        zkBlockNum,
        zkBlk.hash,
        zkBlk.stateRoot,
        zkBundle.poseidonStateRootBytes32,
        zkHeadNum,
        zkHeadBlk.hash,
        zkRootSigs
      )
    ).wait();
    const zkHeaderSyncGas = Number(zkRootRcpt.gasUsed);

    const issuerSigZk = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: tidZk,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcUnit,
      authorityEpoch: epochZk,
      decision: 1,
    });
    const evHashZk = ethers.id("e9-ev-zk");
    const populatedZk = await (
      escrow.connect(polRelayer) as ethers.Contract
    ).paySellerWithZkStateProof.populateTransaction(
      tidZk,
      evHashZk,
      [issuerSigZk],
      {
        ethBlockNumber: BigInt(zkBlockNum),
        decisionEpoch: epochZk,
        commitEpoch: BigInt(recZk.commitEpoch),
        poseidonStateRoot: zkBundle.poseidonStateRoot,
        a: zkBundle.a,
        b: zkBundle.b,
        c: zkBundle.c,
      }
    );
    const zkRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithZkStateProof(
        tidZk,
        evHashZk,
        [issuerSigZk],
        {
          ethBlockNumber: BigInt(zkBlockNum),
          decisionEpoch: epochZk,
          commitEpoch: BigInt(recZk.commitEpoch),
          poseidonStateRoot: zkBundle.poseidonStateRoot,
          a: zkBundle.a,
          b: zkBundle.b,
          c: zkBundle.c,
        }
      )
    ).wait();
    const zkGas = Number(zkRcpt.gasUsed);
    rows.push({
      mechanismId: "L1_ZK_SNARK_BN254",
      label: "BN254 ZK-SNARK Proof",
      trustModel: "Synced L1 stateRoot + Poseidon Root (Circom Groth16)",
      headerSyncGas: zkHeaderSyncGas,
      verifySettleGas: zkGas,
      totalSingleTxGas: zkHeaderSyncGas + zkGas,
      amortizedBatch4Gas: Math.round(zkHeaderSyncGas / 4) + zkGas,
      amortizedBatch16Gas: Math.round(zkHeaderSyncGas / 16) + zkGas,
      calldataBytes: hexByteLength(populatedZk.data),
      mptAccountNodes: null,
      mptStorageNodes: null,
      proverSourceNote:
        "Compiled Circom 2 (l1_state_inclusion.circom) + snarkjs Groth16 depth-8 Poseidon inclusion over seeded L1 commit leaves verified via EIP-196/197 ecPairing.",
    });
  }

  // 8. Trustless Beacon Sync-Committee BN254 ZK Light Client + Real 3-Block RLP Header Chain + MPT
  {
    const beaconZk = (await new ethers.ContractFactory(
      zkArt.abi,
      zkArt.bytecode,
      polDeployer
    ).deploy()) as ethers.Contract;
    await beaconZk.waitForDeployment();
    const beaconVk = zkManifest.circuits.beaconFinalityCheckpoint.evmVk;
    await (
      await beaconZk.setVerifyingKey(
        beaconVk.alpha1.map((x) => BigInt(x)),
        beaconVk.beta2.map((r) => r.map((x) => BigInt(x))),
        beaconVk.gamma2.map((r) => r.map((x) => BigInt(x))),
        beaconVk.delta2.map((r) => r.map((x) => BigInt(x))),
        beaconVk.ic.map((pt) => pt.map((x) => BigInt(x)))
      )
    ).wait();

    const lcArt = loadContractArtifact(
      root,
      "polygon/EthereumL1LightClient.sol/EthereumL1LightClient.json"
    );
    const comm = await deriveBeaconSyncCommittee("BEACON_SYNC_COMMITTEE_E9");
    const commRoot = comm.syncCommitteeRootBytes32;
    const lightClient = (await new ethers.ContractFactory(
      lcArt.abi,
      lcArt.bytecode,
      polDeployer
    ).deploy(await beaconZk.getAddress(), commRoot, 1n, 3n)) as ethers.Contract;
    await lightClient.waitForDeployment();
    await (
      await escrow.setL1FinalityConfig(3, 1, 0, await lightClient.getAddress(), true)
    ).wait();

    const tidBeacon = ethers.id("E9-BEACON-MPT-PAY");
    await (
      await registry.authorizeOrder(tidBeacon, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
    ).wait();
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tidBeacon,
        sellerAddr,
        usdcUnit,
        2,
        epochMpt
      )
    ).wait();
    const txBeaconCommit = await (
      await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tidBeacon)
    ).wait();
    const blkB = txBeaconCommit.blockNumber;
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const chain = await extractEthereumHeaderChain(eth.eip1193, blkB, blkB + 2);
    const beaconProof = await generateCompiledCircomBeaconProof({
      syncCommitteeRoot: commRoot,
      committeeMemberKeys: comm.committeeMemberKeys,
      attestedHeadHash: chain.headBlock.hash,
      targetBlockHash: chain.targetBlock.hash,
      attestedHeadBlock: BigInt(blkB + 2),
      targetBlockNumber: BigInt(blkB),
      workspaceRoot: root,
    });
    const lcRcpt = await (
      await (lightClient.connect(polRelayer) as ethers.Contract).submitBeaconFinalizedHeaderChain(
        chain.rlpHeaders,
        0,
        beaconProof.a,
        beaconProof.b,
        beaconProof.c
      )
    ).wait();
    const lcSyncGas = Number(lcRcpt.gasUsed);

    const mptBeaconBundle = await extractEthereumMptCommitProof(
      eth.eip1193,
      fundShareAddr,
      tidBeacon,
      blkB,
      7
    );
    const issuerSigBeacon = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: tidBeacon,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcUnit,
      authorityEpoch: epochMpt,
      decision: 1,
    });
    const evHashBeacon = ethers.id("e9-ev-beacon-mpt");
    const popBeaconMpt = await (
      escrow.connect(polRelayer) as ethers.Contract
    ).paySellerWithMptProof.populateTransaction(
      tidBeacon,
      epochMpt,
      evHashBeacon,
      [issuerSigBeacon],
      {
        ethBlockNumber: BigInt(blkB),
        accountProof: mptBeaconBundle.accountProof,
        committedSlotProof: mptBeaconBundle.committedSlotProof,
        commitEpochSlotProof: mptBeaconBundle.commitEpochSlotProof,
      }
    );
    const beaconPayRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithMptProof(
        tidBeacon,
        epochMpt,
        evHashBeacon,
        [issuerSigBeacon],
        {
          ethBlockNumber: BigInt(blkB),
          accountProof: mptBeaconBundle.accountProof,
          committedSlotProof: mptBeaconBundle.committedSlotProof,
          commitEpochSlotProof: mptBeaconBundle.commitEpochSlotProof,
        }
      )
    ).wait();
    const beaconVerifyGas = Number(beaconPayRcpt.gasUsed);
    rows.push({
      mechanismId: "L1_BEACON_ZK_AND_MPT",
      label: "Beacon ZK + L1 MPT",
      trustModel: "BN254 Sync-Committee + RLP Chain + MPT",
      headerSyncGas: lcSyncGas,
      verifySettleGas: beaconVerifyGas,
      totalSingleTxGas: lcSyncGas + beaconVerifyGas,
      amortizedBatch4Gas: Math.round(lcSyncGas / 4) + beaconVerifyGas,
      amortizedBatch16Gas: Math.round(lcSyncGas / 16) + beaconVerifyGas,
      calldataBytes: hexByteLength(popBeaconMpt.data),
      mptAccountNodes: mptBeaconBundle.accountProof.length,
      mptStorageNodes:
        mptBeaconBundle.committedSlotProof.length + mptBeaconBundle.commitEpochSlotProof.length,
      proverSourceNote:
        "Zero witness root trust: 512-validator PSE-PPoT BN254 Beacon ZK proof + 3 real L1 RLP headers decoded on-chain (K_ETH=3) + EIP-1186 MPT.",
    });

    // 9. Native Mainnet 512-validator BLS12-381 Sync Committee (EIP-2537 0x0c/0x0d/0x0f/0x11 + RFC 9380 + SSZ) + RLP + EIP-1186 MPT
    const blsComm = deriveMainnetBlsSyncCommittee512("BEACON_BLS12381_E9");
    await (await lightClient.setBlsSyncCommittee(blsComm.syncCommitteeSszRoot, 1n)).wait();

    const tidBls = ethers.id("E9-BEACON-BLS12381-MPT-PAY");
    await (
      await registry.authorizeOrder(tidBls, buyerAddr, sellerAddr, shareUnit, usdcUnit, 2)
    ).wait();
    await (
      await (escrow.connect(polBuyer) as ethers.Contract).fundEscrow(
        tidBls,
        sellerAddr,
        usdcUnit,
        2,
        epochMpt
      )
    ).wait();
    const txBlsCommit = await (
      await (fundShare.connect(ethSeller) as ethers.Contract).executeTradeTransfer(tidBls)
    ).wait();
    const blkBls = txBlsCommit.blockNumber;
    await eth.eip1193.request({ method: "hardhat_mine", params: ["0x2"] });
    const blsChain = await extractEthereumHeaderChain(eth.eip1193, blkBls, blkBls + 2);
    const blsBuilt = buildMainnetBlsAttestation512({
      committee: blsComm,
      slot: BigInt(9_000_000 + blkBls + 2),
      executionBlockNumber: BigInt(blkBls + 2),
      executionBlockHash: blsChain.headBlock.hash,
      executionStateRoot: blsChain.headBlock.stateRoot,
    });
    const popBlsSync = await (
      lightClient.connect(polRelayer) as ethers.Contract
    ).submitBeaconBls12381HeaderChain.populateTransaction(
      blsChain.rlpHeaders,
      0,
      blsBuilt.attestation
    );
    const blsSyncRcpt = await (
      await (lightClient.connect(polRelayer) as ethers.Contract).submitBeaconBls12381HeaderChain(
        blsChain.rlpHeaders,
        0,
        blsBuilt.attestation
      )
    ).wait();
    const blsSyncGas = Number(blsSyncRcpt.gasUsed);

    const mptBlsBundle = await extractEthereumMptCommitProof(
      eth.eip1193,
      fundShareAddr,
      tidBls,
      blkBls,
      7
    );
    const issuerSigBls = await ethIssuer.signTypedData(domain, EIP712_DECISION_TYPES, {
      tradeId: tidBls,
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcUnit,
      authorityEpoch: epochMpt,
      decision: 1,
    });
    const evHashBls = ethers.id("e9-ev-bls12381-mpt");
    const popBlsMpt = await (
      escrow.connect(polRelayer) as ethers.Contract
    ).paySellerWithMptProof.populateTransaction(
      tidBls,
      epochMpt,
      evHashBls,
      [issuerSigBls],
      {
        ethBlockNumber: BigInt(blkBls),
        accountProof: mptBlsBundle.accountProof,
        committedSlotProof: mptBlsBundle.committedSlotProof,
        commitEpochSlotProof: mptBlsBundle.commitEpochSlotProof,
      }
    );
    const blsPayRcpt = await (
      await (escrow.connect(polRelayer) as ethers.Contract).paySellerWithMptProof(
        tidBls,
        epochMpt,
        evHashBls,
        [issuerSigBls],
        {
          ethBlockNumber: BigInt(blkBls),
          accountProof: mptBlsBundle.accountProof,
          committedSlotProof: mptBlsBundle.committedSlotProof,
          commitEpochSlotProof: mptBlsBundle.commitEpochSlotProof,
        }
      )
    ).wait();
    const blsVerifyGas = Number(blsPayRcpt.gasUsed);
    rows.push({
      mechanismId: "L1_BEACON_BLS12381_AND_MPT",
      label: "Mainnet BLS12-381 + MPT",
      trustModel: "EIP-2537 512 BLS12-381 + SSZ + RLP + MPT",
      headerSyncGas: blsSyncGas,
      verifySettleGas: blsVerifyGas,
      totalSingleTxGas: blsSyncGas + blsVerifyGas,
      amortizedBatch4Gas: Math.round(blsSyncGas / 4) + blsVerifyGas,
      amortizedBatch16Gas: Math.round(blsSyncGas / 16) + blsVerifyGas,
      calldataBytes: hexByteLength(popBlsMpt.data),
      mptAccountNodes: mptBlsBundle.accountProof.length,
      mptStorageNodes:
        mptBlsBundle.committedSlotProof.length + mptBlsBundle.commitEpochSlotProof.length,
      proverSourceNote: `Mainnet 512 BLS12-381 (EIP-2537 0x0c/0x0d/0x0f/0x11, 342/512 signers, ${hexByteLength(popBlsSync.data)} B sync calldata) + SSZ + MPT.`,
    });
  }

  return {
    generatedAtIso: new Date().toISOString(),
    seededL1TrieTrades,
    witnessHeaderCommittee: "2-of-3 Witness L1 StateRoot Oracle",
    zkDeployGas,
    zkVkSetupGas,
    rows,
  };
}
