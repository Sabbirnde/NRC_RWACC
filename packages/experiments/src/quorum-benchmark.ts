import { ethers } from "ethers";
import { resolveWorkspaceRoot } from "@rwa/shared";
import {
  createIndependentEvmProvider,
  loadContractArtifact,
  EIP712_COMMIT_TYPES,
  EIP712_DECISION_TYPES,
  EIP712_NON_COMMIT_TYPES,
  EIP712_STATE_ROOT_TYPES,
} from "@rwa/runtime";
import { wilsonCi95 } from "./stats-ci.js";

export type QuorumModelId = "MAJORITY_CFT" | "BFT_SUPERMAJORITY";

export interface QuorumScalingRow {
  model: QuorumModelId;
  n: number;
  t: number;
  maxCrashTolerated: number;
  committeeSetupGas: number;
  payQuorumGas: number;
  refundQuorumGas: number;
  totalEcdsaVerificationsOnPay: number;
  marginalPayGasPerAddedSigner: number | null;
  livenessAt10PctCrash: number;
  livenessAt20PctCrash: number;
  liveness20Ci95Low: number;
  liveness20Ci95High: number;
  byzantineSafetyAt15PctCorrupt: number;
  byzSafety15Ci95Low: number;
  byzSafety15Ci95High: number;
}

export interface QuorumBenchmarkSuiteResult {
  generatedAtIso: string;
  trialsPerConfig: number;
  rows: QuorumScalingRow[];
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

function simulateCommitteeFaults(
  n: number,
  t: number,
  trials: number,
  seed: number
): {
  liveness10: number;
  liveness20: number;
  liveness20Ci95Low: number;
  liveness20Ci95High: number;
  byzSafe15: number;
  byzSafe15Ci95Low: number;
  byzSafe15Ci95High: number;
} {
  const rng = createRng(seed);
  let live10 = 0;
  let live20 = 0;
  let safe15 = 0;

  for (let i = 0; i < trials; i++) {
    let online10 = 0;
    let online20 = 0;
    let corrupt15 = 0;
    for (let m = 0; m < n; m++) {
      if (rng() >= 0.10) online10 += 1;
      if (rng() >= 0.20) online20 += 1;
      if (rng() < 0.15) corrupt15 += 1;
    }
    if (online10 >= t) live10 += 1;
    if (online20 >= t) live20 += 1;
    if (corrupt15 < t) safe15 += 1;
  }

  const l10Ci = wilsonCi95(live10, trials, 4);
  const l20Ci = wilsonCi95(live20, trials, 4);
  const s15Ci = wilsonCi95(safe15, trials, 4);

  return {
    liveness10: l10Ci.rate,
    liveness20: l20Ci.rate,
    liveness20Ci95Low: l20Ci.ci95Low,
    liveness20Ci95High: l20Ci.ci95High,
    byzSafe15: s15Ci.rate,
    byzSafe15Ci95Low: s15Ci.ci95Low,
    byzSafe15Ci95High: s15Ci.ci95High,
  };
}

export async function runQuorumScalingBenchmark(
  faultTrials = 2000
): Promise<QuorumBenchmarkSuiteResult> {
  const root = resolveWorkspaceRoot();
  const chainId = 31338;
  const pol = await createIndependentEvmProvider(chainId);

  const deployer = await pol.ethersProvider.getSigner(0);
  const buyer = await pol.ethersProvider.getSigner(1);
  const seller = await pol.ethersProvider.getSigner(2);
  const relayer = await pol.ethersProvider.getSigner(4);

  // Use signers 5..11 as 7 independent Issuer / Checkpoint Witness committee members
  const committeeSigners: ethers.Signer[] = [];
  const committeeAddrs: string[] = [];
  for (let idx = 5; idx < 12; idx++) {
    const s = await pol.ethersProvider.getSigner(idx);
    committeeSigners.push(s);
    committeeAddrs.push(await s.getAddress());
  }

  const usdcArt = loadContractArtifact(root, "polygon/MockUSDC.sol/MockUSDC.json");
  const escrowArt = loadContractArtifact(
    root,
    "polygon/CrossChainSettlementEscrow.sol/CrossChainSettlementEscrow.json"
  );

  const usdc = (await new ethers.ContractFactory(
    usdcArt.abi,
    usdcArt.bytecode,
    deployer
  ).deploy()) as ethers.Contract;
  await usdc.waitForDeployment();

  const escrow = (await new ethers.ContractFactory(
    escrowArt.abi,
    escrowArt.bytecode,
    deployer
  ).deploy(await usdc.getAddress(), await relayer.getAddress())) as ethers.Contract;
  await escrow.waitForDeployment();

  const buyerAddr = await buyer.getAddress();
  const sellerAddr = await seller.getAddress();
  const escrowAddr = await escrow.getAddress();

  const initialUsdc = ethers.parseUnits("1000000", 6);
  const tradeUsdc = ethers.parseUnits("1000", 6);
  await (await usdc.mint(buyerAddr, initialUsdc)).wait();
  // Seed 1 unit to seller so every quorum benchmark incurs identical non-zero SSTORE gas
  await (await usdc.mint(sellerAddr, 1n)).wait();
  await (
    await (usdc.connect(buyer) as ethers.Contract).approve(escrowAddr, initialUsdc)
  ).wait();

  const domain = {
    name: "RWACrossChainSettlementEscrow",
    version: "1",
    chainId,
    verifyingContract: escrowAddr,
  };

  const configs: Array<{ model: QuorumModelId; n: number; t: number }> = [
    { model: "MAJORITY_CFT", n: 1, t: 1 },
    { model: "MAJORITY_CFT", n: 3, t: 2 },
    { model: "MAJORITY_CFT", n: 5, t: 3 },
    { model: "MAJORITY_CFT", n: 7, t: 4 },
    { model: "BFT_SUPERMAJORITY", n: 3, t: 3 },
    { model: "BFT_SUPERMAJORITY", n: 5, t: 4 },
    { model: "BFT_SUPERMAJORITY", n: 7, t: 5 },
  ];

  const rows: QuorumScalingRow[] = [];
  const baselinePayGasByModel = new Map<QuorumModelId, { t: number; gas: number }>();

  for (let i = 0; i < configs.length; i++) {
    const { model, n, t } = configs[i];
    const subset = committeeSigners.slice(0, n);
    const subsetAddrs = committeeAddrs.slice(0, n);

    const setIssuerRcpt = await (
      await escrow.setIssuerCommittee(subsetAddrs, t)
    ).wait();
    const setWitnessRcpt = await (
      await escrow.setWitnessCommittee(subsetAddrs, t)
    ).wait();
    const committeeSetupGas =
      Number(setIssuerRcpt.gasUsed) + Number(setWitnessRcpt.gasUsed);

    // Sort first t signers by ascending lowercase Ethereum address (as required by duplicate-free verifier)
    const activeWithAddr = await Promise.all(
      subset.slice(0, t).map(async (s) => ({
        signer: s,
        addr: (await s.getAddress()).toLowerCase(),
      }))
    );
    activeWithAddr.sort((a, b) => (a.addr < b.addr ? -1 : 1));
    const sortedT = activeWithAddr.map((x) => x.signer);

    // 1. Live Pay Quorum transaction
    const payTradeId = ethers.id(`QUORUM-PAY-${model}-${n}-${t}`);
    await (
      await (escrow.connect(buyer) as ethers.Contract).fundEscrow(
        payTradeId,
        sellerAddr,
        tradeUsdc,
        2,
        1n
      )
    ).wait();

    const commitBlock = 200n + BigInt(i);
    const commitHash = ethers.id(`eth-block-${commitBlock}`);
    const evHashPay = ethers.id(`ev-pay-${model}-${n}-${t}`);
    const ckptPaySigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_STATE_ROOT_TYPES, {
          ethBlockNumber: commitBlock,
          blockHash: commitHash,
          stateRoot: ethers.id(`eth-root-${commitBlock}`),
          attestedHeadBlock: commitBlock + 2n,
          attestedHeadBlockHash: ethers.id(`eth-head-${commitBlock + 2n}`),
        })
      )
    );
    await (
      await (escrow.connect(relayer) as ethers.Contract).submitL1StateRootWithQuorum(
        commitBlock,
        commitHash,
        ethers.id(`eth-root-${commitBlock}`),
        commitBlock + 2n,
        ethers.id(`eth-head-${commitBlock + 2n}`),
        ckptPaySigs
      )
    ).wait();

    const issuerPaySigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_DECISION_TYPES, {
          tradeId: payTradeId,
          buyer: buyerAddr,
          seller: sellerAddr,
          usdcAmount: tradeUsdc,
          authorityEpoch: 1n,
          decision: 1,
        })
      )
    );
    const witnessPaySigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_COMMIT_TYPES, {
          tradeId: payTradeId,
          commitEpoch: 1n,
          commitBlock,
          commitBlockHash: commitHash,
        })
      )
    );

    const payRcpt = await (
      await (escrow.connect(relayer) as ethers.Contract).paySellerWithQuorum(
        payTradeId,
        1n,
        1n,
        commitBlock,
        commitHash,
        evHashPay,
        issuerPaySigs,
        witnessPaySigs
      )
    ).wait();
    const payQuorumGas = Number(payRcpt.gasUsed);

    // 2. Live Refund Quorum transaction
    const refundTradeId = ethers.id(`QUORUM-REFUND-${model}-${n}-${t}`);
    await (
      await (escrow.connect(buyer) as ethers.Contract).fundEscrow(
        refundTradeId,
        sellerAddr,
        tradeUsdc,
        2,
        1n
      )
    ).wait();
    const evHashRefund = ethers.id(`ev-refund-${model}-${n}-${t}`);

    const checkedBlock = 51n + BigInt(i);
    const checkedHash = ethers.id(`quorum-eth-checked-${n}-${t}`);
    const ckptRefundSigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_STATE_ROOT_TYPES, {
          ethBlockNumber: checkedBlock,
          blockHash: checkedHash,
          stateRoot: ethers.id(`eth-root-${checkedBlock}`),
          attestedHeadBlock: checkedBlock + 2n,
          attestedHeadBlockHash: ethers.id(`eth-head-${checkedBlock + 2n}`),
        })
      )
    );
    await (
      await (escrow.connect(relayer) as ethers.Contract).submitL1StateRootWithQuorum(
        checkedBlock,
        checkedHash,
        ethers.id(`eth-root-${checkedBlock}`),
        checkedBlock + 2n,
        ethers.id(`eth-head-${checkedBlock + 2n}`),
        ckptRefundSigs
      )
    ).wait();
    const issuerRefundSigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_DECISION_TYPES, {
          tradeId: refundTradeId,
          buyer: buyerAddr,
          seller: sellerAddr,
          usdcAmount: tradeUsdc,
          authorityEpoch: 2n,
          decision: 2,
        })
      )
    );
    const witnessRefundSigs = await Promise.all(
      sortedT.map((s) =>
        s.signTypedData(domain, EIP712_NON_COMMIT_TYPES, {
          tradeId: refundTradeId,
          checkedBlock,
          checkedBlockHash: checkedHash,
          committed: false,
        })
      )
    );

    const refundRcpt = await (
      await (escrow.connect(relayer) as ethers.Contract).refundBuyerWithQuorum(
        refundTradeId,
        2n,
        checkedBlock,
        checkedHash,
        evHashRefund,
        issuerRefundSigs,
        witnessRefundSigs
      )
    ).wait();
    const refundQuorumGas = Number(refundRcpt.gasUsed);

    // Marginal gas overhead relative to previous point in same model (or 1-of-1 baseline)
    const prev = baselinePayGasByModel.get(model) ?? baselinePayGasByModel.get("MAJORITY_CFT");
    let marginalPayGasPerAddedSigner: number | null = null;
    if (prev && t > prev.t) {
      marginalPayGasPerAddedSigner = Math.round(
        (payQuorumGas - prev.gas) / (2 * (t - prev.t))
      );
    }
    baselinePayGasByModel.set(model, { t, gas: payQuorumGas });

    const faults = simulateCommitteeFaults(n, t, faultTrials, 55000 + i * 97);

    rows.push({
      model,
      n,
      t,
      maxCrashTolerated: n - t,
      committeeSetupGas,
      payQuorumGas,
      refundQuorumGas,
      totalEcdsaVerificationsOnPay: 2 * t,
      marginalPayGasPerAddedSigner,
      livenessAt10PctCrash: faults.liveness10,
      livenessAt20PctCrash: faults.liveness20,
      liveness20Ci95Low: faults.liveness20Ci95Low,
      liveness20Ci95High: faults.liveness20Ci95High,
      byzantineSafetyAt15PctCorrupt: faults.byzSafe15,
      byzSafety15Ci95Low: faults.byzSafe15Ci95Low,
      byzSafety15Ci95High: faults.byzSafe15Ci95High,
    });
  }

  return {
    generatedAtIso: new Date().toISOString(),
    trialsPerConfig: faultTrials,
    rows,
  };
}
