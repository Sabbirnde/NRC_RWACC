import fs from "node:fs";
import path from "node:path";
import "@nomicfoundation/hardhat-chai-matchers";
import { expect } from "chai";
import { ethers } from "hardhat";
import * as snarkjs from "snarkjs";
import { buildPoseidon } from "circomlibjs";
import { bls12_381 } from "@noble/curves/bls12-381";
import { sha256 } from "@noble/hashes/sha256";
import type {
  CrossChainSettlementEscrow,
  IssuerAuthorityRegistry,
  MockUSDC,
  TokenizedFundShare,
} from "../typechain-types";

function formatProofForEvm(proof: {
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
    b: [
      [BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])],
      [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])],
    ],
    c: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])],
  };
}

function loadZkManifest() {
  const contractsRoot = path.resolve(__dirname, "..");
  const manifestPath = path.join(contractsRoot, "circuits", "build", "zk-circuits-manifest.json");
  return {
    contractsRoot,
    manifest: JSON.parse(fs.readFileSync(manifestPath, "utf8")),
  };
}

describe("Cross-Chain RWA Settlement Contracts (Ethereum + Polygon PoS)", function () {
  async function deployFixture() {
    const [issuerAdmin, buyer, seller, guard, attacker] = await ethers.getSigners();

    const Registry = await ethers.getContractFactory("IssuerAuthorityRegistry");
    const registry = (await Registry.deploy(issuerAdmin.address)) as unknown as IssuerAuthorityRegistry;

    const FundShare = await ethers.getContractFactory("TokenizedFundShare");
    const fundShare = (await FundShare.deploy(
      "Tokenized US Treasury Fund",
      "tUSTB",
      issuerAdmin.address,
      await registry.getAddress()
    )) as unknown as TokenizedFundShare;

    const MockUSDCFactory = await ethers.getContractFactory("MockUSDC");
    const usdc = (await MockUSDCFactory.deploy()) as unknown as MockUSDC;

    const Escrow = await ethers.getContractFactory("CrossChainSettlementEscrow");
    const escrow = (await Escrow.deploy(
      await usdc.getAddress(),
      guard.address
    )) as unknown as CrossChainSettlementEscrow;

    // Mint 100 tUSTB shares to seller, 500,000 USDC to buyer
    const shares = ethers.parseUnits("100", 18);
    const usdcAmount = ethers.parseUnits("100000", 6);
    await fundShare.connect(issuerAdmin).mint(seller.address, shares);
    await usdc.mint(buyer.address, ethers.parseUnits("500000", 6));

    // Whitelist buyer initially
    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Initial KYC approved");

    return {
      registry,
      fundShare,
      usdc,
      escrow,
      issuerAdmin,
      buyer,
      seller,
      guard,
      attacker,
      shares,
      usdcAmount,
    };
  }

  it("Policy C: completes happy-path share commit and emits PAID on-chain receipt once", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    const tradeId = ethers.id("TRADE-HAPPY-001");

    const epochBefore = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeId,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2 // POLICY_C_VERSIONED_EPOCH
    );

    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epochBefore);

    await fundShare.connect(seller).executeTradeTransfer(tradeId);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares);

    const evidenceHash = ethers.id("evidence-happy-001");
    await expect(escrow.connect(guard).paySeller(tradeId, epochBefore, evidenceHash))
      .to.emit(escrow, "OnChainReceipt")
      .withArgs(
        tradeId,
        1,
        seller.address,
        usdcAmount,
        epochBefore,
        evidenceHash,
        (await ethers.provider.getBlockNumber()) + 1
      );

    expect(await usdc.balanceOf(seller.address)).to.equal(usdcAmount);

    // S1: Idempotency blocks duplicate payment OR refund after PAID
    await expect(
      escrow.connect(guard).paySeller(tradeId, epochBefore, evidenceHash)
    ).to.be.revertedWith("Escrow: position not HELD");
    await expect(
      escrow.connect(guard).refundBuyer(tradeId, epochBefore, evidenceHash)
    ).to.be.revertedWith("Escrow: position not HELD");
  });

  it("Policy A vs Policy C: mid-flight revocation allows Policy A commit (unsafe S4) but blocks Policy C commit", async function () {
    const { registry, fundShare, issuerAdmin, buyer, seller, shares, usdcAmount } =
      await deployFixture();
    await fundShare.connect(issuerAdmin).mint(seller.address, shares);

    const tradeA = ethers.id("TRADE-POLICY-A-REVOKED");
    const tradeC = ethers.id("TRADE-POLICY-C-REVOKED");

    await registry.connect(issuerAdmin).authorizeOrder(
      tradeA,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      0 // POLICY_A_ORDER_TIME
    );
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeC,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2 // POLICY_C_VERSIONED_EPOCH
    );

    // Mid-flight issuer revocation + ABORT_FINAL for tradeC
    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Sanctions list hit");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 2, "Mid-flight revocation ABORT_FINAL");

    // Policy A STILL executes share transfer despite revocation!
    await fundShare.connect(seller).executeTradeTransfer(tradeA);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares);

    // Policy C blocks share transfer cleanly!
    await expect(
      fundShare.connect(seller).executeTradeTransfer(tradeC)
    ).to.be.revertedWith("PolicyC: trade decision not COMMIT_AUTHORIZED");
  });

  it("Escrow access control and S5 epoch guards reject unauthorized caller or stale epoch", async function () {
    const { registry, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    const tradeId = ethers.id("TRADE-GUARD-001");

    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Epoch bump");
    const orderEpoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeId,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2
    );

    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, orderEpoch);

    const evHash = ethers.id("ev-1");
    await expect(
      escrow.connect(attacker).paySeller(tradeId, orderEpoch, evHash)
    ).to.be.revertedWith("Escrow: caller is not settlementGuard");

    await expect(
      escrow.connect(guard).refundBuyer(tradeId, orderEpoch - 1n, evHash)
    ).to.be.revertedWith("Escrow: stale authorityEpoch");

    await escrow.connect(guard).refundBuyer(tradeId, orderEpoch, evHash);
    const receipt = await escrow.getReceipt(tradeId);
    expect(receipt.exists).to.equal(true);
    expect(receipt.outcome).to.equal(2); // REFUNDED
    expect(receipt.recipient).to.equal(buyer.address);
  });

  it("Policy B: transfer-time re-check rejects pre-commit revocation on Ethereum", async function () {
    const { registry, fundShare, issuerAdmin, buyer, seller, shares, usdcAmount } =
      await deployFixture();

    const tradeB = ethers.id("TRADE-POLICY-B-REVOKED");
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeB,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      1 // POLICY_B_TRANSFER_RECHECK
    );

    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Pre-transfer KYC suspension");
    await expect(
      fundShare.connect(seller).executeTradeTransfer(tradeB)
    ).to.be.revertedWith("PolicyB: buyer ineligible at transfer time");
  });

  it("Proof-based settlement: verifies EIP-712 issuer signature + Ethereum commit attestation and rejects forged signatures", async function () {
    const { registry, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();

    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const tradeId = ethers.id("TRADE-EIP712-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeId,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2
    );
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: await escrow.getAddress(),
    };

    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };

    const commitTypes = {
      EthereumCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "commitEpoch", type: "uint256" },
        { name: "commitBlock", type: "uint256" },
        { name: "commitBlockHash", type: "bytes32" },
      ],
    };

    const commitBlock = 42n;
    const commitBlockHash = ethers.id("eth-block-42");
    const evidenceHash = ethers.id("ev-eip712-001");

    const validIssuerSig = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: epoch,
      decision: 1, // COMMIT_AUTHORIZED
    });

    const forgedIssuerSig = await attacker.signTypedData(domain, decisionTypes, {
      tradeId,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: epoch,
      decision: 1,
    });

    const validCommitSig = await guard.signTypedData(domain, commitTypes, {
      tradeId,
      commitEpoch: epoch,
      commitBlock,
      commitBlockHash,
    });

    // Without on-chain finalized L1 checkpoint, even valid issuer + witness sigs MUST revert!
    await expect(
      escrow
        .connect(attacker)
        .paySellerWithProof(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          validIssuerSig,
          validCommitSig
        )
    ).to.be.revertedWithCustomError(escrow, "EscrowL1BlockNotFinalized");

    const stateRootTypes = {
      L1StateRootAttestation: [
        { name: "ethBlockNumber", type: "uint256" },
        { name: "blockHash", type: "bytes32" },
        { name: "stateRoot", type: "bytes32" },
        { name: "attestedHeadBlock", type: "uint256" },
        { name: "attestedHeadBlockHash", type: "bytes32" },
      ],
    };
    const rootHash42 = ethers.id("eth-root-42");
    const prematureHeadSig = await guard.signTypedData(domain, stateRootTypes, {
      ethBlockNumber: commitBlock,
      blockHash: commitBlockHash,
      stateRoot: rootHash42,
      attestedHeadBlock: commitBlock + 1n, // depth = 2 < K_ETH = 3
      attestedHeadBlockHash: ethers.id("eth-head-43"),
    });
    await expect(
      escrow.submitL1StateRootWithQuorum(
        commitBlock,
        commitBlockHash,
        rootHash42,
        commitBlock + 1n,
        ethers.id("eth-head-43"),
        [prematureHeadSig]
      )
    ).to.be.revertedWithCustomError(escrow, "EscrowL1FinalityDepthNotMet");

    // Finalize checkpoint with K_ETH = 3 depth (head = commitBlock + 2)
    const finalizedRootSig = await guard.signTypedData(domain, stateRootTypes, {
      ethBlockNumber: commitBlock,
      blockHash: commitBlockHash,
      stateRoot: rootHash42,
      attestedHeadBlock: commitBlock + 2n,
      attestedHeadBlockHash: ethers.id("eth-head-44"),
    });
    await escrow.submitL1StateRootWithQuorum(
      commitBlock,
      commitBlockHash,
      rootHash42,
      commitBlock + 2n,
      ethers.id("eth-head-44"),
      [finalizedRootSig]
    );

    await expect(
      escrow
        .connect(attacker)
        .paySellerWithProof(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          forgedIssuerSig,
          validCommitSig
        )
    ).to.be.revertedWith("Escrow: invalid issuer sig");

    // Permissionless relayer (even attacker account) succeeds ONLY with valid cryptographic proofs!
    await expect(
      escrow
        .connect(attacker)
        .paySellerWithProof(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          validIssuerSig,
          validCommitSig
        )
    ).to.emit(escrow, "OnChainReceipt");

    expect(await usdc.balanceOf(seller.address)).to.equal(usdcAmount);
  });

  it("Threshold quorum (t-of-n): verifies 2-of-3 & 3-of-5 committees and blocks duplicate/insufficient/non-member signatures", async function () {
    const { registry, usdc, escrow, buyer, seller, attacker, shares, usdcAmount } =
      await deployFixture();
    const signers = await ethers.getSigners();
    const committee5 = signers.slice(5, 10); // 5 independent committee members
    const memberAddrs = committee5.map((s) => s.address);

    await expect(escrow.setIssuerCommittee([], 1)).to.be.revertedWith("Escrow: empty committee");
    await expect(escrow.setIssuerCommittee([memberAddrs[0], memberAddrs[0]], 1)).to.be.revertedWith(
      "Escrow: duplicate member"
    );
    await expect(escrow.setIssuerCommittee(memberAddrs, 6)).to.be.revertedWith(
      "Escrow: invalid threshold"
    );

    await escrow.setIssuerCommittee(memberAddrs, 3); // 3-of-5 quorum
    await escrow.setWitnessCommittee(memberAddrs, 3); // 3-of-5 quorum

    const tradeId = ethers.id("TRADE-QUORUM-3OF5");
    const epoch = await registry.authorityEpoch();
    await registry.authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: await escrow.getAddress(),
    };
    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };
    const commitTypes = {
      EthereumCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "commitEpoch", type: "uint256" },
        { name: "commitBlock", type: "uint256" },
        { name: "commitBlockHash", type: "bytes32" },
      ],
    };

    const commitBlock = 100n;
    const commitBlockHash = ethers.id("eth-block-100");
    const evidenceHash = ethers.id("ev-quorum-3of5");

    // Sort 3 signers by ascending address as required by duplicate-free verifier
    const sorted3 = [...committee5.slice(0, 3)].sort((a, b) =>
      a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
    );

    const issuerSigs = await Promise.all(
      sorted3.map((s) =>
        s.signTypedData(domain, decisionTypes, {
          tradeId,
          buyer: buyer.address,
          seller: seller.address,
          usdcAmount,
          authorityEpoch: epoch,
          decision: 1,
        })
      )
    );
    const witnessSigs = await Promise.all(
      sorted3.map((s) =>
        s.signTypedData(domain, commitTypes, {
          tradeId,
          commitEpoch: epoch,
          commitBlock,
          commitBlockHash,
        })
      )
    );

    const stateRootTypesQ = {
      L1StateRootAttestation: [
        { name: "ethBlockNumber", type: "uint256" },
        { name: "blockHash", type: "bytes32" },
        { name: "stateRoot", type: "bytes32" },
        { name: "attestedHeadBlock", type: "uint256" },
        { name: "attestedHeadBlockHash", type: "bytes32" },
      ],
    };
    const rootHash100 = ethers.id("eth-root-100");
    const ckptQSigs = await Promise.all(
      sorted3.map((s) =>
        s.signTypedData(domain, stateRootTypesQ, {
          ethBlockNumber: commitBlock,
          blockHash: commitBlockHash,
          stateRoot: rootHash100,
          attestedHeadBlock: commitBlock + 2n,
          attestedHeadBlockHash: ethers.id("eth-head-102"),
        })
      )
    );
    await escrow.submitL1StateRootWithQuorum(
      commitBlock,
      commitBlockHash,
      rootHash100,
      commitBlock + 2n,
      ethers.id("eth-head-102"),
      ckptQSigs
    );

    // 1. Insufficient sigs (< 3)
    await expect(
      escrow
        .connect(attacker)
        .paySellerWithQuorum(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          issuerSigs.slice(0, 2),
          witnessSigs
        )
    ).to.be.revertedWith("Escrow: insufficient quorum sigs");

    // 2. Duplicate signer replay attack
    await expect(
      escrow
        .connect(attacker)
        .paySellerWithQuorum(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          [issuerSigs[0], issuerSigs[0], issuerSigs[1]],
          witnessSigs
        )
    ).to.be.revertedWith("Escrow: duplicate or unsorted signer");

    // 3. Valid 3-of-5 quorum settles cleanly
    await expect(
      escrow
        .connect(attacker)
        .paySellerWithQuorum(
          tradeId,
          epoch,
          epoch,
          commitBlock,
          commitBlockHash,
          evidenceHash,
          issuerSigs,
          witnessSigs
        )
    ).to.emit(escrow, "OnChainReceipt");
    expect(await usdc.balanceOf(seller.address)).to.equal(usdcAmount);
  });

  it("Inventory contention & reservation: blocks double-pledging seller tUSTB and frees shares on abort", async function () {
    const { registry, fundShare, issuerAdmin, buyer, seller, shares, usdcAmount } =
      await deployFixture();
    const signers = await ethers.getSigners();
    const buyer2 = signers[6];
    await registry.connect(issuerAdmin).setEligibility(buyer2.address, true, "Buyer2 KYC");

    // Seller has exactly 100 tUSTB (`shares`), each trade requests 60 tUSTB -> total 120 > 100!
    const sixtyShares = ethers.parseUnits("60", 18);
    const trade1 = ethers.id("TRADE-INV-1");
    const trade2 = ethers.id("TRADE-INV-2");

    await registry.authorizeOrder(trade1, buyer.address, seller.address, sixtyShares, usdcAmount, 2);
    await registry.authorizeOrder(trade2, buyer2.address, seller.address, sixtyShares, usdcAmount, 2);

    await fundShare.connect(seller).reserveSharesForTrade(trade1);
    expect(await fundShare.availableBalanceOf(seller.address)).to.equal(ethers.parseUnits("40", 18));

    // Trade 2 cannot over-subscribe seller's remaining 40 available tUSTB
    await expect(
      fundShare.connect(seller).reserveSharesForTrade(trade2)
    ).to.be.revertedWith("TokenizedFundShare: insufficient available shares");

    // If Trade 1 aborts and releases reservation, Trade 2 reserves and settles cleanly!
    await fundShare.connect(seller).releaseTradeReservation(trade1);
    await fundShare.connect(seller).reserveSharesForTrade(trade2);
    await fundShare.connect(seller).executeTradeTransfer(trade2);
    expect(await fundShare.balanceOf(buyer2.address)).to.equal(sixtyShares);
  });

  it("Hold-timeout escalation & custodian recovery: requires holdTimeoutBlocks and Witness attestation", async function () {
    const { registry, usdc, escrow, issuerAdmin, buyer, seller, guard, shares, usdcAmount } =
      await deployFixture();

    await escrow.setCustodianConfig(issuerAdmin.address, 20);
    await escrow.setWitnessCommittee([guard.address], 1);

    const tradeId = ethers.id("TRADE-TIMEOUT-001");
    const epoch = await registry.authorityEpoch();
    await registry.authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    // Premature escalation before 20 blocks reverts
    await expect(escrow.connect(buyer).escalateHoldTimeout(tradeId)).to.be.revertedWith(
      "Escrow: hold window active"
    );

    // Advance 20 blocks on Polygon PoS
    await ethers.provider.send("hardhat_mine", ["0x14"]);
    await expect(escrow.connect(buyer).escalateHoldTimeout(tradeId)).to.emit(escrow, "HoldEscalated");

    // Witness signs EthereumNonCommitAttestation(committed = false)
    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: await escrow.getAddress(),
    };
    const nonCommitTypes = {
      EthereumNonCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "checkedBlock", type: "uint256" },
        { name: "checkedBlockHash", type: "bytes32" },
        { name: "committed", type: "bool" },
      ],
    };
    const checkedBlock = 55n;
    const checkedHash = ethers.id("eth-checked-55");
    const stateRoot55 = ethers.id("eth-root-55");
    const rootSig55 = await guard.signTypedData(
      domain,
      {
        L1StateRootAttestation: [
          { name: "ethBlockNumber", type: "uint256" },
          { name: "blockHash", type: "bytes32" },
          { name: "stateRoot", type: "bytes32" },
          { name: "attestedHeadBlock", type: "uint256" },
          { name: "attestedHeadBlockHash", type: "bytes32" },
        ],
      },
      {
        ethBlockNumber: checkedBlock,
        blockHash: checkedHash,
        stateRoot: stateRoot55,
        attestedHeadBlock: checkedBlock + 2n,
        attestedHeadBlockHash: ethers.id("eth-head-57"),
      }
    );
    await escrow.submitL1StateRootWithQuorum(
      checkedBlock,
      checkedHash,
      stateRoot55,
      checkedBlock + 2n,
      ethers.id("eth-head-57"),
      [rootSig55]
    );
    const witnessSig = await guard.signTypedData(domain, nonCommitTypes, {
      tradeId,
      checkedBlock,
      checkedBlockHash: checkedHash,
      committed: false,
    });

    const evHash = ethers.id("ev-custodian-refund");
    await expect(
      escrow
        .connect(issuerAdmin)
        .resolveEscalatedHold(tradeId, 2, epoch, checkedBlock, checkedHash, evHash, [witnessSig])
    ).to.emit(escrow, "CustodianRecoveryExecuted");

    const receipt = await escrow.getReceipt(tradeId);
    expect(receipt.outcome).to.equal(2); // REFUNDED
    expect(receipt.recipient).to.equal(buyer.address);
  });

  it("L1 Timeout Order Cancellation: blocks late Ethereum share commit after cancellation", async function () {
    const { registry, fundShare, issuerAdmin, buyer, seller, shares, usdcAmount } =
      await deployFixture();
    const tradeId = ethers.id("TRADE-ETH-CANCEL-001");
    await registry.connect(issuerAdmin).authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await registry.connect(issuerAdmin).cancelOrderOnTimeout(tradeId, "Polygon escrow hold timeout");

    await expect(fundShare.connect(seller).executeTradeTransfer(tradeId)).to.be.revertedWith(
      "TokenizedFundShare: order cancelled by timeout"
    );
  });

  it("MPT State Proof Settlement: settles PAID via live EIP-1186 eth_getProof and supports MPT exclusion refund", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    const fundShareAddr = await fundShare.getAddress();
    const escrowAddr = await escrow.getAddress();

    await escrow.setL1ProofConfig(fundShareAddr, 7, ethers.ZeroAddress);
    await escrow.setIssuerCommittee([issuerAdmin.address], 1);
    await escrow.setWitnessCommittee([guard.address], 1);
    await escrow.setCustodianConfig(issuerAdmin.address, 20);

    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: escrowAddr,
    };
    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };
    const stateRootTypes = {
      L1StateRootAttestation: [
        { name: "ethBlockNumber", type: "uint256" },
        { name: "blockHash", type: "bytes32" },
        { name: "stateRoot", type: "bytes32" },
        { name: "attestedHeadBlock", type: "uint256" },
        { name: "attestedHeadBlockHash", type: "bytes32" },
      ],
    };

    // Case A: Committed trade settled permissionlessly via genuine EIP-1186 eth_getProof
    const tradePay = ethers.id("TRADE-MPT-PAY-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradePay, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount * 2n);
    await escrow.connect(buyer).fundEscrow(tradePay, seller.address, usdcAmount, 2, epoch);

    const commitTx = await fundShare.connect(seller).executeTradeTransfer(tradePay);
    const commitRcpt = await commitTx.wait();
    const blkNum = commitRcpt!.blockNumber;
    const blk = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkNum), false]);
    await ethers.provider.send("hardhat_mine", ["0x2"]);
    const headBlk = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkNum + 2), false]);

    const coder = ethers.AbiCoder.defaultAbiCoder();
    const baseSlot = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradePay, 7n]));
    const epochSlot = ethers.toBeHex(BigInt(baseSlot) + 1n, 32);
    const mptProof = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [baseSlot, epochSlot],
      ethers.toQuantity(blkNum),
    ]);

    const witnessRootSig = await guard.signTypedData(domain, stateRootTypes, {
      ethBlockNumber: BigInt(blkNum),
      blockHash: blk.hash,
      stateRoot: blk.stateRoot,
      attestedHeadBlock: BigInt(blkNum + 2),
      attestedHeadBlockHash: headBlk.hash,
    });
    await escrow.submitL1StateRootWithQuorum(
      blkNum,
      blk.hash,
      blk.stateRoot,
      blkNum + 2,
      headBlk.hash,
      [witnessRootSig]
    );

    const issuerSig = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId: tradePay,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: epoch,
      decision: 1,
    });

    // Reject tampered storage node
    const badStorageProof = [...mptProof.storageProof[0].proof];
    badStorageProof[0] = "0x" + "ff".repeat(32);
    await expect(
      escrow.paySellerWithMptProof(tradePay, epoch, ethers.id("ev-mpt-bad"), [issuerSig], {
        ethBlockNumber: blkNum,
        accountProof: mptProof.accountProof,
        committedSlotProof: badStorageProof,
        commitEpochSlotProof: mptProof.storageProof[1].proof,
      })
    ).to.be.revertedWith("MPT: node hash mismatch");

    // Genuine EIP-1186 MPT proof settles PAID without any commit witness signature
    await expect(
      escrow.paySellerWithMptProof(tradePay, epoch, ethers.id("ev-mpt-pay"), [issuerSig], {
        ethBlockNumber: blkNum,
        accountProof: mptProof.accountProof,
        committedSlotProof: mptProof.storageProof[0].proof,
        commitEpochSlotProof: mptProof.storageProof[1].proof,
      })
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradePay)).outcome).to.equal(1);

    // Case B: Uncommitted escalated trade cannot refund using committed trade proof, succeeds permissionlessly (non-custodian) on non-inclusion proof
    const tradeRefund = ethers.id("TRADE-MPT-REFUND-002");
    await registry.connect(issuerAdmin).authorizeOrder(tradeRefund, buyer.address, seller.address, shares, usdcAmount, 2);
    await escrow.connect(buyer).fundEscrow(tradeRefund, seller.address, usdcAmount, 2, epoch);
    await ethers.provider.send("hardhat_mine", ["0x14"]);
    await escrow.connect(buyer).escalateHoldTimeout(tradeRefund);

    const baseSlotMissing = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeRefund, 7n]));
    const exclProof = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [baseSlotMissing],
      ethers.toQuantity(blkNum),
    ]);
    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithMptExclusionProof(
          tradeRefund,
          epoch,
          blkNum,
          ethers.id("ev-mpt-ref"),
          exclProof.accountProof,
          exclProof.storageProof[0].proof
        )
    ).to.emit(escrow, "CustodianRecoveryExecuted");
    expect((await escrow.getReceipt(tradeRefund)).outcome).to.equal(2);

    // Case C: Trying to refund a committed trade on an escalated copy fails if commit proof proves committed==1
    await fundShare.connect(issuerAdmin).mint(seller.address, shares);
    const tradeAlreadyCommitted = ethers.id("TRADE-MPT-EXCL-REJECT");
    await registry.connect(issuerAdmin).authorizeOrder(tradeAlreadyCommitted, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeAlreadyCommitted, seller.address, usdcAmount, 2, epoch);
    const tx3 = await fundShare.connect(seller).executeTradeTransfer(tradeAlreadyCommitted);
    const rcpt3 = await tx3.wait();
    const blk3 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(rcpt3!.blockNumber), false]);
    await ethers.provider.send("hardhat_mine", ["0x2"]);
    const headBlk3 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(rcpt3!.blockNumber + 2), false]);
    const sigRoot3 = await guard.signTypedData(domain, stateRootTypes, {
      ethBlockNumber: BigInt(rcpt3!.blockNumber),
      blockHash: blk3.hash,
      stateRoot: blk3.stateRoot,
      attestedHeadBlock: BigInt(rcpt3!.blockNumber + 2),
      attestedHeadBlockHash: headBlk3.hash,
    });
    await escrow.submitL1StateRootWithQuorum(
      rcpt3!.blockNumber,
      blk3.hash,
      blk3.stateRoot,
      rcpt3!.blockNumber + 2,
      headBlk3.hash,
      [sigRoot3]
    );
    await ethers.provider.send("hardhat_mine", ["0x14"]);
    await escrow.connect(buyer).escalateHoldTimeout(tradeAlreadyCommitted);
    const slot3 = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeAlreadyCommitted, 7n]));
    const inclProof3 = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [slot3],
      ethers.toQuantity(rcpt3!.blockNumber),
    ]);
    await expect(
      escrow
        .connect(issuerAdmin)
        .refundBuyerWithMptExclusionProof(
          tradeAlreadyCommitted,
          epoch,
          rcpt3!.blockNumber,
          ethers.id("ev-should-fail"),
          inclProof3.accountProof,
          inclProof3.storageProof[0].proof
        )
    ).to.be.revertedWith("Escrow: canonical L1 share commit exists");
  });

  it("ZK State Proof Settlement: verifies compiled Circom 2 Groth16 Poseidon inclusion via ZkStateProofVerifier and rejects tampered inputs", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();

    const { contractsRoot, manifest } = loadZkManifest();
    const l1Cfg = manifest.circuits.l1StateInclusion;
    const wasmPath = path.join(contractsRoot, l1Cfg.wasmRelPath);
    const zkeyPath = path.join(contractsRoot, l1Cfg.zkeyRelPath);

    const ZkFactory = await ethers.getContractFactory("ZkStateProofVerifier");
    const zkVerifier = await ZkFactory.deploy();
    const zkAddr = await zkVerifier.getAddress();
    const fundShareAddr = await fundShare.getAddress();
    const escrowAddr = await escrow.getAddress();

    const vk = l1Cfg.evmVk;
    await zkVerifier.setVerifyingKey(
      vk.alpha1.map((x: string) => BigInt(x)),
      vk.beta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      vk.gamma2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      vk.delta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      vk.ic.map((pt: string[]) => pt.map((x: string) => BigInt(x)))
    );

    await escrow.setL1ProofConfig(fundShareAddr, 7, zkAddr);
    await escrow.setIssuerCommittee([issuerAdmin.address], 1);
    await escrow.setWitnessCommittee([guard.address], 1);

    const tradeId = ethers.id("TRADE-ZK-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    const commitTx = await fundShare.connect(seller).executeTradeTransfer(tradeId);
    const commitRcpt = await commitTx.wait();
    const blkNum = commitRcpt!.blockNumber;
    const commitBlk = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkNum), false]);
    await ethers.provider.send("hardhat_mine", ["0x2"]);
    const headBlk = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkNum + 2), false]);

    const poseidon = await buildPoseidon();
    const pHash = (vals: bigint[]) => poseidon.F.toObject(poseidon(vals)) as bigint;
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const committedSlot = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeId, 7n]));
    const mask128 = (1n << 128n) - 1n;
    const stateRootHi = BigInt(commitBlk.stateRoot) >> 128n;
    const stateRootLo = BigInt(commitBlk.stateRoot) & mask128;
    const tradeIdHi = BigInt(tradeId) >> 128n;
    const tradeIdLo = BigInt(tradeId) & mask128;
    const slotHi = BigInt(committedSlot) >> 128n;
    const slotLo = BigInt(committedSlot) & mask128;

    const slotHash = pHash([BigInt(fundShareAddr), 7n, slotHi, slotLo]);
    const commitHash = pHash([tradeIdHi, tradeIdLo, epoch, 1n, BigInt(blkNum)]);
    const leaf = pHash([stateRootHi, stateRootLo, slotHash, commitHash]);

    const depth = 8;
    let cur = leaf;
    const pathElements: string[] = [];
    const pathIndices: number[] = [];
    for (let d = 0; d < depth; d++) {
      pathElements.push("0");
      pathIndices.push(0);
      cur = pHash([cur, 0n]);
    }
    const poseidonRoot = cur;
    const poseidonRootBytes32 = ethers.toBeHex(poseidonRoot, 32);

    const networkZk = await ethers.provider.getNetwork();
    const zkDomain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: networkZk.chainId,
      verifyingContract: escrowAddr,
    };
    const poseidonRootSig = await guard.signTypedData(
      zkDomain,
      {
        L1PoseidonStateRootAttestation: [
          { name: "ethBlockNumber", type: "uint256" },
          { name: "blockHash", type: "bytes32" },
          { name: "stateRoot", type: "bytes32" },
          { name: "poseidonStateRoot", type: "bytes32" },
          { name: "attestedHeadBlock", type: "uint256" },
          { name: "attestedHeadBlockHash", type: "bytes32" },
        ],
      },
      {
        ethBlockNumber: BigInt(blkNum),
        blockHash: commitBlk.hash,
        stateRoot: commitBlk.stateRoot,
        poseidonStateRoot: poseidonRootBytes32,
        attestedHeadBlock: BigInt(blkNum + 2),
        attestedHeadBlockHash: headBlk.hash,
      }
    );
    await escrow.submitL1PoseidonRootWithQuorum(
      blkNum,
      commitBlk.hash,
      commitBlk.stateRoot,
      poseidonRootBytes32,
      blkNum + 2,
      headBlk.hash,
      [poseidonRootSig]
    );

    const { proof } = await snarkjs.groth16.fullProve(
      {
        poseidonStateRoot: poseidonRoot.toString(),
        stateRootHi: stateRootHi.toString(),
        stateRootLo: stateRootLo.toString(),
        tradeIdHi: tradeIdHi.toString(),
        tradeIdLo: tradeIdLo.toString(),
        commitEpoch: epoch.toString(),
        committed: "1",
        ethFundShareAddr: BigInt(fundShareAddr).toString(),
        storageSlotIndex: "7",
        blockNumber: blkNum.toString(),
        storageSlotHi: slotHi.toString(),
        storageSlotLo: slotLo.toString(),
        pathElements,
        pathIndices,
      },
      wasmPath,
      zkeyPath,
      undefined,
      { singleThread: true },
      { singleThread: true }
    );
    const evmProof = formatProofForEvm(proof);

    const issuerSig = await issuerAdmin.signTypedData(
      zkDomain,
      {
        VersionedTradeDecision: [
          { name: "tradeId", type: "bytes32" },
          { name: "buyer", type: "address" },
          { name: "seller", type: "address" },
          { name: "usdcAmount", type: "uint256" },
          { name: "authorityEpoch", type: "uint256" },
          { name: "decision", type: "uint8" },
        ],
      },
      {
        tradeId,
        buyer: buyer.address,
        seller: seller.address,
        usdcAmount,
        authorityEpoch: epoch,
        decision: 1,
      }
    );

    // Tampered poseidonStateRoot rejects on-chain
    await expect(
      escrow.paySellerWithZkStateProof(tradeId, ethers.id("ev-zk-bad-root"), [issuerSig], {
        ethBlockNumber: BigInt(blkNum),
        decisionEpoch: epoch,
        commitEpoch: epoch,
        poseidonStateRoot: poseidonRoot + 1n,
        a: evmProof.a,
        b: evmProof.b,
        c: evmProof.c,
      })
    ).to.be.revertedWithCustomError(escrow, "EscrowPoseidonRootMismatch");

    // Wrong commitEpoch breaks real Circom Groth16 pairing equation
    await expect(
      escrow.paySellerWithZkStateProof(tradeId, ethers.id("ev-zk-bad"), [issuerSig], {
        ethBlockNumber: BigInt(blkNum),
        decisionEpoch: epoch,
        commitEpoch: epoch + 1n,
        poseidonStateRoot: poseidonRoot,
        a: evmProof.a,
        b: evmProof.b,
        c: evmProof.c,
      })
    ).to.be.revertedWith("Escrow: invalid ZK state proof");

    // Real compiled Circom 2 Groth16 proof passes BN254 pairing precompile and settles PAID
    await expect(
      escrow.paySellerWithZkStateProof(tradeId, ethers.id("ev-zk-ok"), [issuerSig], {
        ethBlockNumber: BigInt(blkNum),
        decisionEpoch: epoch,
        commitEpoch: epoch,
        poseidonStateRoot: poseidonRoot,
        a: evmProof.a,
        b: evmProof.b,
        c: evmProof.c,
      })
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeId)).outcome).to.equal(1);
  });

  it("L1 Mempool priority race: front-running revocation reverts queued executeTradeTransfer in-block while override recovers settlement", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    const tradeId = ethers.id("TRADE-MEMPOOL-RACE-001");

    const orderEpoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeId,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2 // POLICY_C_VERSIONED_EPOCH
    );

    const escrowAddr = await escrow.getAddress();
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, orderEpoch);

    const latestBlock = await ethers.provider.getBlock("latest");
    const baseFee = latestBlock?.baseFeePerGas ?? ethers.parseUnits("1", "gwei");
    const lowTip = ethers.parseUnits("1", "gwei");
    const lowMax = baseFee * 2n + ethers.parseUnits("10", "gwei");
    const highTip = ethers.parseUnits("25", "gwei");
    const highMax = baseFee * 2n + ethers.parseUnits("50", "gwei");

    await ethers.provider.send("evm_setAutomine", [false]);
    try {
      const sellerNonce = await ethers.provider.getTransactionCount(seller.address, "pending");
      const issuerNonce = await ethers.provider.getTransactionCount(issuerAdmin.address, "pending");

      // Seller queues executeTradeTransfer first while buyer is still eligible in latest state
      const queuedTransferTx = await fundShare
        .connect(seller)
        .executeTradeTransfer(tradeId, {
          nonce: sellerNonce,
          maxPriorityFeePerGas: lowTip,
          maxFeePerGas: lowMax,
          gasLimit: 500_000n,
        });

      // Issuer queues higher-priority KYC revocation + HOLD_REVIEW in the SAME mempool
      const frontRunRevokeTx = await registry
        .connect(issuerAdmin)
        .setEligibility(buyer.address, false, "Mempool sanctions intercept", {
          nonce: issuerNonce,
          maxPriorityFeePerGas: highTip,
          maxFeePerGas: highMax,
          gasLimit: 300_000n,
        });
      const frontRunDecisionTx = await registry
        .connect(issuerAdmin)
        .recordTradeDecision(tradeId, 0, "Mempool front-run HOLD_REVIEW", {
          nonce: issuerNonce + 1,
          maxPriorityFeePerGas: highTip,
          maxFeePerGas: highMax,
          gasLimit: 300_000n,
        });

      // Mine a single block containing all 3 mempool transactions ordered by priority fee
      await ethers.provider.send("evm_mine", []);

      const revokeReceipt = await ethers.provider.getTransactionReceipt(frontRunRevokeTx.hash);
      const decisionReceipt = await ethers.provider.getTransactionReceipt(frontRunDecisionTx.hash);
      const transferReceipt = await ethers.provider.getTransactionReceipt(queuedTransferTx.hash);

      expect(revokeReceipt).to.not.equal(null);
      expect(decisionReceipt).to.not.equal(null);
      expect(transferReceipt).to.not.equal(null);

      // All three landed in the same mined L1 block, with issuer txs ordered ahead of seller's tx
      expect(revokeReceipt!.blockNumber).to.equal(transferReceipt!.blockNumber);
      expect(decisionReceipt!.blockNumber).to.equal(transferReceipt!.blockNumber);
      expect(revokeReceipt!.index).to.be.lessThan(transferReceipt!.index);
      expect(decisionReceipt!.index).to.be.lessThan(transferReceipt!.index);

      // Revocation/HOLD succeeded; queued executeTradeTransfer reverted cleanly in-block
      expect(revokeReceipt!.status).to.equal(1);
      expect(decisionReceipt!.status).to.equal(1);
      expect(transferReceipt!.status).to.equal(0);

      // Zero leakage (S2/S4): buyer received 0 shares, escrow stays HELD
      expect(await fundShare.balanceOf(buyer.address)).to.equal(0n);
      expect((await escrow.getEscrow(tradeId)).state).to.equal(1); // HELD
    } finally {
      await ethers.provider.send("evm_setAutomine", [true]);
    }

    // Issuer clears manual review with higher-epoch override -> fresh transfer & PAID settlement succeed
    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Manual compliance cleared");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeId, 1, "Higher-epoch COMMIT_AUTHORIZED override");
    const overrideEpoch = await registry.authorityEpoch();
    expect(overrideEpoch).to.be.greaterThan(orderEpoch);

    await fundShare.connect(seller).executeTradeTransfer(tradeId);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares);

    await expect(
      escrow.connect(guard).paySeller(tradeId, overrideEpoch, ethers.id("ev-mempool-override"))
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeId)).outcome).to.equal(1); // PAID
  });

  it("Symmetric actor scope: concurrent seller freeze creates symmetric Policy C HOLD, blocks partial buyer-only clearance, and settles after dual clearance", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await fundShare.connect(issuerAdmin).mint(seller.address, shares);

    const tradeA = ethers.id("TRADE-SYMMETRIC-A");
    const tradeC = ethers.id("TRADE-SYMMETRIC-C");

    const orderEpoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeA,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      0 // POLICY_A_ORDER_TIME
    );
    await registry.connect(issuerAdmin).authorizeOrder(
      tradeC,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2 // POLICY_C_VERSIONED_EPOCH
    );

    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeC, seller.address, usdcAmount, 2, orderEpoch);

    // Concurrent sanctions: revoke buyer AND freeze seller mid-flight
    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Buyer temporary KYC review");
    await registry.connect(issuerAdmin).setAccountFrozen(seller.address, true, "Seller sanction freeze");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 0, "Symmetric dual-actor HOLD_REVIEW");
    expect(await registry.areActorsCompliant(buyer.address, seller.address)).to.equal(false);

    // Policy A fails S4 symmetrically: frozen seller can still transfer shares under order-time snapshot!
    await fundShare.connect(seller).executeTradeTransfer(tradeA);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares);

    // Partial clearance: restoring buyer alone keeps Policy C blocked while seller remains frozen!
    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Buyer KYC restored");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 1, "Attempted partial override");
    expect(await registry.areActorsCompliant(buyer.address, seller.address)).to.equal(false);
    await expect(
      fundShare.connect(seller).executeTradeTransfer(tradeC)
    ).to.be.revertedWith("PolicyC: seller currently frozen");

    // Full dual-actor clearance: unfreeze seller + higher-epoch COMMIT_AUTHORIZED enables transfer & PAID
    await registry.connect(issuerAdmin).setAccountFrozen(seller.address, false, "Seller sanction lifted");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 1, "Dual-actor compliance cleared");
    const clearanceEpoch = await registry.authorityEpoch();
    expect(await registry.areActorsCompliant(buyer.address, seller.address)).to.equal(true);
    expect(clearanceEpoch).to.be.greaterThan(orderEpoch);

    await fundShare.connect(seller).executeTradeTransfer(tradeC);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares * 2n);

    await expect(
      escrow.connect(guard).paySeller(tradeC, clearanceEpoch, ethers.id("ev-symmetric-ok"))
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeC)).outcome).to.equal(1); // PAID
  });

  it("refundBuyerWithProof and refundBuyerWithQuorum S3 defense: require witness EthereumNonCommitAttestation and reject issuer-only post-commit abort", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: await escrow.getAddress(),
    };
    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };
    const nonCommitTypes = {
      EthereumNonCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "checkedBlock", type: "uint256" },
        { name: "checkedBlockHash", type: "bytes32" },
        { name: "committed", type: "bool" },
      ],
    };

    // 1. Canonical commit occurred -> compromised issuer signs ABORT_FINAL -> witness refuses -> forged/committed witness sigs MUST revert (S3!)
    const tradeCommitted = ethers.id("TRADE-REFUND-PROOF-S3-BLOCK");
    const epoch1 = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeCommitted, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeCommitted, seller.address, usdcAmount, 2, epoch1);
    await fundShare.connect(seller).executeTradeTransfer(tradeCommitted);

    // Compromised issuer attempts post-commit ABORT_FINAL
    await registry.connect(issuerAdmin).recordTradeDecision(tradeCommitted, 2, "Compromised post-commit abort");
    const abortEpoch1 = await registry.authorityEpoch();
    const issuerAbortSig1 = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId: tradeCommitted,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: abortEpoch1,
      decision: 2,
    });
    const checkedBlock1 = 99n;
    const checkedHash1 = ethers.id("eth-block-99");
    const rootTypesNc = {
      L1StateRootAttestation: [
        { name: "ethBlockNumber", type: "uint256" },
        { name: "blockHash", type: "bytes32" },
        { name: "stateRoot", type: "bytes32" },
        { name: "attestedHeadBlock", type: "uint256" },
        { name: "attestedHeadBlockHash", type: "bytes32" },
      ],
    };
    const rootSig99 = await guard.signTypedData(domain, rootTypesNc, {
      ethBlockNumber: checkedBlock1,
      blockHash: checkedHash1,
      stateRoot: ethers.id("eth-root-99"),
      attestedHeadBlock: 101n,
      attestedHeadBlockHash: ethers.id("eth-head-101"),
    });
    await escrow.submitL1StateRootWithQuorum(
      checkedBlock1,
      checkedHash1,
      ethers.id("eth-root-99"),
      101n,
      ethers.id("eth-head-101"),
      [rootSig99]
    );
    const forgedWitnessSig = await attacker.signTypedData(domain, nonCommitTypes, {
      tradeId: tradeCommitted,
      checkedBlock: checkedBlock1,
      checkedBlockHash: checkedHash1,
      committed: false,
    });
    const wrongCommittedFlagSig = await guard.signTypedData(domain, nonCommitTypes, {
      tradeId: tradeCommitted,
      checkedBlock: checkedBlock1,
      checkedBlockHash: checkedHash1,
      committed: true,
    });

    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithProof(
          tradeCommitted,
          abortEpoch1,
          checkedBlock1,
          checkedHash1,
          ethers.id("ev-s3-block-1"),
          issuerAbortSig1,
          forgedWitnessSig
        )
    ).to.be.revertedWith("Escrow: invalid non-commit attestation");

    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithProof(
          tradeCommitted,
          abortEpoch1,
          checkedBlock1,
          checkedHash1,
          ethers.id("ev-s3-block-2"),
          issuerAbortSig1,
          wrongCommittedFlagSig
        )
    ).to.be.revertedWith("Escrow: invalid non-commit attestation");

    // 2. Genuine uncommitted abort -> valid issuer ABORT_FINAL + valid witness nonCommitAttestation settles REFUNDED
    const tradeUncommitted = ethers.id("TRADE-REFUND-PROOF-VALID");
    const epoch2 = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeUncommitted, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeUncommitted, seller.address, usdcAmount, 2, epoch2);
    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Pre-commit KYC abort");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeUncommitted, 2, "Genuine ABORT_FINAL");
    const abortEpoch2 = await registry.authorityEpoch();
    const issuerAbortSig2 = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId: tradeUncommitted,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: abortEpoch2,
      decision: 2,
    });
    const validNonCommitSig = await guard.signTypedData(domain, nonCommitTypes, {
      tradeId: tradeUncommitted,
      checkedBlock: 105n,
      checkedBlockHash: ethers.id("eth-block-105"),
      committed: false,
    });
    const rootSig105 = await guard.signTypedData(domain, rootTypesNc, {
      ethBlockNumber: 105n,
      blockHash: ethers.id("eth-block-105"),
      stateRoot: ethers.id("eth-root-105"),
      attestedHeadBlock: 107n,
      attestedHeadBlockHash: ethers.id("eth-head-107"),
    });
    await escrow.submitL1StateRootWithQuorum(
      105n,
      ethers.id("eth-block-105"),
      ethers.id("eth-root-105"),
      107n,
      ethers.id("eth-head-107"),
      [rootSig105]
    );
    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithProof(
          tradeUncommitted,
          abortEpoch2,
          105n,
          ethers.id("eth-block-105"),
          ethers.id("ev-refund-proof-ok"),
          issuerAbortSig2,
          validNonCommitSig
        )
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeUncommitted)).outcome).to.equal(2);

    // 3. Threshold quorum refundBuyerWithQuorum requires 2-of-3 issuer AND 2-of-3 witness non-commit quorum
    const signers = await ethers.getSigners();
    const committee3 = signers.slice(5, 8);
    const sorted2 = [...committee3.slice(0, 2)].sort((a, b) =>
      a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
    );
    await escrow.setIssuerCommittee(committee3.map((s) => s.address), 2);
    await escrow.setWitnessCommittee(committee3.map((s) => s.address), 2);

    const tradeQ = ethers.id("TRADE-REFUND-QUORUM-2OF3");
    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Re-enabled for quorum trade");
    const epochQ = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeQ, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(await escrow.getAddress(), usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeQ, seller.address, usdcAmount, 2, epochQ);

    const abortEpochQ = epochQ + 1n;
    const issuerQSigs = await Promise.all(
      sorted2.map((s) =>
        s.signTypedData(domain, decisionTypes, {
          tradeId: tradeQ,
          buyer: buyer.address,
          seller: seller.address,
          usdcAmount,
          authorityEpoch: abortEpochQ,
          decision: 2,
        })
      )
    );
    const witnessQSigs = await Promise.all(
      sorted2.map((s) =>
        s.signTypedData(domain, nonCommitTypes, {
          tradeId: tradeQ,
          checkedBlock: 120n,
          checkedBlockHash: ethers.id("eth-block-120"),
          committed: false,
        })
      )
    );
    const rootQSigs120 = await Promise.all(
      sorted2.map((s) =>
        s.signTypedData(domain, rootTypesNc, {
          ethBlockNumber: 120n,
          blockHash: ethers.id("eth-block-120"),
          stateRoot: ethers.id("eth-root-120"),
          attestedHeadBlock: 122n,
          attestedHeadBlockHash: ethers.id("eth-head-122"),
        })
      )
    );
    await escrow.submitL1StateRootWithQuorum(
      120n,
      ethers.id("eth-block-120"),
      ethers.id("eth-root-120"),
      122n,
      ethers.id("eth-head-122"),
      rootQSigs120
    );

    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithQuorum(
          tradeQ,
          abortEpochQ,
          120n,
          ethers.id("eth-block-120"),
          ethers.id("ev-refund-quorum-fail"),
          issuerQSigs,
          witnessQSigs.slice(0, 1)
        )
    ).to.be.revertedWith("Escrow: insufficient quorum sigs");

    await expect(
      escrow
        .connect(attacker)
        .refundBuyerWithQuorum(
          tradeQ,
          abortEpochQ,
          120n,
          ethers.id("eth-block-120"),
          ethers.id("ev-refund-quorum-ok"),
          issuerQSigs,
          witnessQSigs
        )
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeQ)).outcome).to.equal(2);
  });

  it("EthereumL1LightClient: verifies compiled Circom 2 Beacon ZK proof + real RLP header chain + K_ETH/K_POL/maturity lag and blocks witness bypass in strict mode", async function () {
    this.timeout(180_000);
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const { contractsRoot, manifest } = loadZkManifest();
    const bCfg = manifest.circuits.beaconFinalityCheckpoint;
    const beaconWasmPath = path.join(contractsRoot, bCfg.wasmRelPath);
    const beaconZkeyPath = path.join(contractsRoot, bCfg.zkeyRelPath);

    // 1. Deploy 8-input BN254 ZK verifier loaded with real compiled Circom 2 Beacon VK
    const ZkFactory = await ethers.getContractFactory("ZkStateProofVerifier");
    const beaconZk = await ZkFactory.deploy();
    const bVk = bCfg.evmVk;
    await beaconZk.setVerifyingKey(
      bVk.alpha1.map((x: string) => BigInt(x)),
      bVk.beta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.gamma2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.delta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.ic.map((pt: string[]) => pt.map((x: string) => BigInt(x)))
    );

    const poseidon = await buildPoseidon();
    const pHash = (vals: bigint[]) => poseidon.F.toObject(poseidon(vals)) as bigint;
    const derive512Committee = (prefix: string) => {
      const keys = Array.from({ length: 512 }, (_, idx) =>
        BigInt(ethers.id(`${prefix}#validator-${idx}`)) & ((1n << 248n) - 1n)
      );
      const midHashes = Array.from({ length: 32 }, (_, g) => pHash(keys.slice(g * 16, (g + 1) * 16)));
      const rootVal = pHash([pHash(midHashes.slice(0, 16)), pHash(midHashes.slice(16, 32))]);
      return { keys, rootVal, rootHex: ethers.toBeHex(rootVal, 32) };
    };
    const comm512 = derive512Committee("TEST_BEACON_VALIDATOR");
    const commKeys = comm512.keys;
    const commRootVal = comm512.rootVal;
    const commRoot = comm512.rootHex;
    const bits512 = Array.from({ length: 512 }, (_, i) => (i < 342 ? 1 : 0));
    let maskLo = 0n;
    let maskHi = 0n;
    let maskTail = 0n;
    for (let i = 0; i < 248; i++) {
      if (bits512[i]) maskLo |= 1n << BigInt(i);
      if (bits512[248 + i]) maskHi |= 1n << BigInt(i);
    }
    for (let i = 0; i < 16; i++) {
      if (bits512[496 + i]) maskTail |= 1n << BigInt(i);
    }

    const makeBeaconProof = async (
      pubInputs: bigint[],
      signerKeys: bigint[] = commKeys,
      signerRootVal: bigint = commRootVal
    ) => {
      const msgHash1 = pHash(pubInputs.slice(0, 6));
      const binding = pHash([
        msgHash1,
        pubInputs[6],
        pubInputs[7],
        signerRootVal,
        maskLo,
        maskHi,
        maskTail,
      ]);
      const { proof } = await snarkjs.groth16.fullProve(
        {
          arg0: pubInputs[0].toString(),
          arg1: pubInputs[1].toString(),
          arg2: pubInputs[2].toString(),
          arg3: pubInputs[3].toString(),
          arg4: pubInputs[4].toString(),
          arg5: pubInputs[5].toString(),
          arg6: pubInputs[6].toString(),
          arg7: pubInputs[7].toString(),
          committeeMemberKeys: signerKeys.map((k) => k.toString()),
          participationBits: bits512,
          attestationBinding: binding.toString(),
        },
        beaconWasmPath,
        beaconZkeyPath,
        undefined,
        { singleThread: true },
        { singleThread: true }
      );
      return formatProofForEvm(proof);
    };
    const toQ = (v: any) => (!v || v === "0x" || BigInt(v) === 0n ? "0x" : ethers.toBeArray(BigInt(v)));
    const encodeRlpHeader = (b: any) => {
      const fields: any[] = [
        b.parentHash, b.sha3Uncles, b.miner, b.stateRoot, b.transactionsRoot,
        b.receiptsRoot, b.logsBloom, toQ(b.difficulty), toQ(b.number),
        toQ(b.gasLimit), toQ(b.gasUsed), toQ(b.timestamp), b.extraData, b.mixHash, b.nonce,
      ];
      if (b.baseFeePerGas !== undefined && b.baseFeePerGas !== null) fields.push(toQ(b.baseFeePerGas));
      if (b.withdrawalsRoot !== undefined && b.withdrawalsRoot !== null) fields.push(b.withdrawalsRoot);
      if (b.blobGasUsed !== undefined && b.blobGasUsed !== null) fields.push(toQ(b.blobGasUsed));
      if (b.excessBlobGas !== undefined && b.excessBlobGas !== null) fields.push(toQ(b.excessBlobGas));
      if (b.parentBeaconBlockRoot !== undefined && b.parentBeaconBlockRoot !== null) fields.push(b.parentBeaconBlockRoot);
      if (b.requestsHash !== undefined && b.requestsHash !== null) fields.push(b.requestsHash);
      return ethers.encodeRlp(fields);
    };

    const LightClientFactory = await ethers.getContractFactory("EthereumL1LightClient");
    const lightClient = await LightClientFactory.deploy(await beaconZk.getAddress(), commRoot, 1n, 3n);

    const fundShareAddr = await fundShare.getAddress();
    const escrowAddr = await escrow.getAddress();
    await escrow.setL1ProofConfig(fundShareAddr, 7, ethers.ZeroAddress);
    // Strict Beacon Light-Client mode: K_ETH=3, K_POL=3, checkpoint maturity lag=3 blocks
    await escrow.setL1FinalityConfig(3, 3, 3, await lightClient.getAddress(), true);

    const tradeId = ethers.id("TRADE-BEACON-LC-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    const commitTx = await fundShare.connect(seller).executeTradeTransfer(tradeId);
    const commitRcpt = await commitTx.wait();
    const blkB = commitRcpt!.blockNumber;

    // Witness quorum checkpoint submission is blocked when strict Beacon light-client mode is enabled
    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: escrowAddr,
    };
    const fakeWitnessRootSig = await guard.signTypedData(
      domain,
      {
        L1StateRootAttestation: [
          { name: "ethBlockNumber", type: "uint256" },
          { name: "blockHash", type: "bytes32" },
          { name: "stateRoot", type: "bytes32" },
          { name: "attestedHeadBlock", type: "uint256" },
          { name: "attestedHeadBlockHash", type: "bytes32" },
        ],
      },
      {
        ethBlockNumber: BigInt(blkB),
        blockHash: commitRcpt!.blockHash,
        stateRoot: ethers.id("ignored"),
        attestedHeadBlock: BigInt(blkB + 2),
        attestedHeadBlockHash: ethers.id("ignored-head"),
      }
    );
    await expect(
      escrow.submitL1StateRootWithQuorum(
        blkB,
        commitRcpt!.blockHash,
        ethers.id("ignored"),
        blkB + 2,
        ethers.id("ignored-head"),
        [fakeWitnessRootSig]
      )
    ).to.be.revertedWithCustomError(escrow, "EscrowLightClientRequired");

    // Mine only 1 more block (chain len = 2 < K_ETH = 3) -> LightClient MUST reject short chain
    await ethers.provider.send("hardhat_mine", ["0x1"]);
    const rawB = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB), false]);
    const rawB1 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB + 1), false]);
    const rlpB = encodeRlpHeader(rawB);
    const rlpB1 = encodeRlpHeader(rawB1);
    expect(ethers.keccak256(rlpB)).to.equal(rawB.hash);

    const mask128 = (1n << 128n) - 1n;
    const shortProof = await makeBeaconProof([
      BigInt(commRoot) >> 128n, BigInt(commRoot) & mask128,
      BigInt(rawB1.hash) >> 128n, BigInt(rawB1.hash) & mask128,
      BigInt(rawB.hash) >> 128n, BigInt(rawB.hash) & mask128,
      BigInt(blkB + 1), BigInt(blkB),
    ]);
    await expect(
      lightClient.submitBeaconFinalizedHeaderChain([rlpB, rlpB1], 0, shortProof.a, shortProof.b, shortProof.c)
    ).to.be.revertedWith("LightClient: chain shorter than K_ETH");

    // Advance 1 more block so chain len = 3 >= K_ETH = 3, but test broken parentHash RLP link first
    await ethers.provider.send("hardhat_mine", ["0x1"]);
    const rawB2 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB + 2), false]);
    const rlpB2 = encodeRlpHeader(rawB2);
    const fullProof = await makeBeaconProof([
      BigInt(commRoot) >> 128n, BigInt(commRoot) & mask128,
      BigInt(rawB2.hash) >> 128n, BigInt(rawB2.hash) & mask128,
      BigInt(rawB.hash) >> 128n, BigInt(rawB.hash) & mask128,
      BigInt(blkB + 2), BigInt(blkB),
    ]);
    await expect(
      lightClient.submitBeaconFinalizedHeaderChain([rlpB, rlpB, rlpB2], 0, fullProof.a, fullProof.b, fullProof.c)
    ).to.be.revertedWith("LightClient: non-contiguous blockNumber");

    // Valid 3-block RLP header chain + valid compiled Circom BN254 Beacon proof succeeds!
    await expect(
      lightClient.submitBeaconFinalizedHeaderChain([rlpB, rlpB1, rlpB2], 0, fullProof.a, fullProof.b, fullProof.c)
    ).to.emit(lightClient, "BeaconCheckpointFinalized");

    const lcInfo = await lightClient.getFinalizedBlockInfo(blkB, rawB.hash);
    expect(lcInfo.finalized).to.equal(true);
    expect(lcInfo.stateRoot).to.equal(rawB.stateRoot);

    const issuerSig = await issuerAdmin.signTypedData(
      domain,
      {
        VersionedTradeDecision: [
          { name: "tradeId", type: "bytes32" },
          { name: "buyer", type: "address" },
          { name: "seller", type: "address" },
          { name: "usdcAmount", type: "uint256" },
          { name: "authorityEpoch", type: "uint256" },
          { name: "decision", type: "uint8" },
        ],
      },
      {
        tradeId,
        buyer: buyer.address,
        seller: seller.address,
        usdcAmount,
        authorityEpoch: epoch,
        decision: 1,
      }
    );

    const coder = ethers.AbiCoder.defaultAbiCoder();
    const baseSlot = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeId, 7n]));
    const epochSlot = ethers.toBeHex(BigInt(baseSlot) + 1n, 32);
    const mptProof = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [baseSlot, epochSlot],
      ethers.toQuantity(blkB),
    ]);

    // Checkpoint recorded at current block -> minCheckpointAgePolBlocks=3 rejects early settlement!
    await expect(
      escrow.connect(attacker).paySellerWithMptProof(tradeId, epoch, ethers.id("ev-beacon-early"), [issuerSig], {
        ethBlockNumber: blkB,
        accountProof: mptProof.accountProof,
        committedSlotProof: mptProof.storageProof[0].proof,
        commitEpochSlotProof: mptProof.storageProof[1].proof,
      })
    ).to.be.revertedWithCustomError(escrow, "EscrowCheckpointMaturityLag");

    // Advance 2 blocks to clear 3-block maturity lag -> permissionless Beacon ZK + MPT settlement pays seller cleanly!
    await ethers.provider.send("hardhat_mine", ["0x2"]);
    await expect(
      escrow.connect(attacker).paySellerWithMptProof(tradeId, epoch, ethers.id("ev-beacon-ok"), [issuerSig], {
        ethBlockNumber: blkB,
        accountProof: mptProof.accountProof,
        committedSlotProof: mptProof.storageProof[0].proof,
        commitEpochSlotProof: mptProof.storageProof[1].proof,
      })
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeId)).outcome).to.equal(1);

    // Sync-committee rotation verified on-chain via compiled Circom BN254 ZK proof (512 validators)
    const rotComm512 = derive512Committee("TEST_BEACON_ROTATED_V2");
    const newCommRoot = rotComm512.rootHex;
    const rotProof = await makeBeaconProof([
      BigInt(commRoot) >> 128n, BigInt(commRoot) & mask128,
      BigInt(newCommRoot) >> 128n, BigInt(newCommRoot) & mask128,
      1n, 2n, 0n, 0n,
    ]);
    await expect(
      lightClient.rotateSyncCommittee(newCommRoot, 2n, rotProof.a, rotProof.b, rotProof.c)
    ).to.emit(lightClient, "SyncCommitteeRotated");
    expect(await lightClient.syncCommitteeRoot()).to.equal(newCommRoot);
  });

  it("EthereumL1LightClient (EIP-2537 BLS12-381): verifies 512-validator sync committee, RFC 9380 hash_to_curve, SSZ branches, negative quorum/forgery gates, and settles PAID via MPT", async function () {
    this.timeout(180_000);
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const { contractsRoot, manifest } = loadZkManifest();
    const bCfg = manifest.circuits.beaconFinalityCheckpoint;
    const ZkFactory = await ethers.getContractFactory("ZkStateProofVerifier");
    const beaconZk = await ZkFactory.deploy();
    const bVk = bCfg.evmVk;
    await beaconZk.setVerifyingKey(
      bVk.alpha1.map((x: string) => BigInt(x)),
      bVk.beta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.gamma2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.delta2.map((r: string[]) => r.map((x: string) => BigInt(x))),
      bVk.ic.map((pt: string[]) => pt.map((x: string) => BigInt(x)))
    );

    const BLS_FR = bls12_381.fields.Fr.ORDER;
    const ETH_DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";
    const pairSha = (a: Uint8Array, b: Uint8Array) => {
      const m = new Uint8Array(64);
      m.set(a, 0);
      m.set(b, 32);
      return sha256(m);
    };
    const u64Le32 = (v: bigint) => {
      const out = new Uint8Array(32);
      let x = v;
      for (let i = 0; i < 8; i++) {
        out[i] = Number(x & 0xffn);
        x >>= 8n;
      }
      return out;
    };
    const fp48To64 = (v: bigint) => {
      const out = new Uint8Array(64);
      let x = v;
      for (let i = 63; i >= 16; i--) {
        out[i] = Number(x & 0xffn);
        x >>= 8n;
      }
      return out;
    };
    const encG1 = (pt: { toAffine(): { x: bigint; y: bigint } }) => {
      const aff = pt.toAffine();
      const out = new Uint8Array(128);
      out.set(fp48To64(aff.x), 0);
      out.set(fp48To64(aff.y), 64);
      return out;
    };
    const encG2 = (pt: {
      toAffine(): { x: { c0: bigint; c1: bigint }; y: { c0: bigint; c1: bigint } };
    }) => {
      const aff = pt.toAffine();
      const out = new Uint8Array(256);
      out.set(fp48To64(aff.x.c0), 0);
      out.set(fp48To64(aff.x.c1), 64);
      out.set(fp48To64(aff.y.c0), 128);
      out.set(fp48To64(aff.y.c1), 192);
      return out;
    };

    // Derive 512 real BLS12-381 SyncCommittee keypairs + SSZ SHA-256 tree root
    const sks: bigint[] = [];
    const unpacked = new Uint8Array(512 * 128);
    let pkLayer: Uint8Array[] = [];
    let aggPkPt = bls12_381.G1.ProjectivePoint.ZERO;
    for (let i = 0; i < 512; i++) {
      const sk = (BigInt(ethers.id(`MAINNET_BLS_TEST_VALIDATOR_${i}`)) % (BLS_FR - 1n)) + 1n;
      const pkPt = bls12_381.G1.ProjectivePoint.BASE.multiply(sk);
      const pk48 = pkPt.toRawBytes(true);
      sks.push(sk);
      unpacked.set(encG1(pkPt), i * 128);
      aggPkPt = aggPkPt.add(pkPt);
      const padded64 = new Uint8Array(64);
      padded64.set(pk48, 0);
      pkLayer.push(sha256(padded64));
    }
    let cur = pkLayer;
    while (cur.length > 1) {
      const nxt: Uint8Array[] = [];
      for (let j = 0; j < cur.length; j += 2) nxt.push(pairSha(cur[j], cur[j + 1]));
      cur = nxt;
    }
    const aggPk48 = aggPkPt.toRawBytes(true);
    const aggPad64 = new Uint8Array(64);
    aggPad64.set(aggPk48, 0);
    const blsCommRoot = ethers.hexlify(pairSha(cur[0], sha256(aggPad64)));

    const LightClientFactory = await ethers.getContractFactory("EthereumL1LightClient");
    const lightClient = await LightClientFactory.deploy(
      await beaconZk.getAddress(),
      ethers.id("BLS_TEST_POSEIDON_ROOT"),
      1n,
      3n
    );
    await lightClient.setBlsSyncCommittee(blsCommRoot, 1n);
    expect(await lightClient.blsSyncCommitteeSszRoot()).to.equal(blsCommRoot);

    const fundShareAddr = await fundShare.getAddress();
    const escrowAddr = await escrow.getAddress();
    await escrow.setL1ProofConfig(fundShareAddr, 7, ethers.ZeroAddress);
    await escrow.setL1FinalityConfig(3, 1, 0, await lightClient.getAddress(), true);

    const tradeId = ethers.id("TRADE-BLS12381-512-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);
    const commitRcpt = await (await fundShare.connect(seller).executeTradeTransfer(tradeId)).wait();
    const blkB = commitRcpt!.blockNumber;
    await ethers.provider.send("hardhat_mine", ["0x2"]);

    const toQ = (v: any) => (!v || v === "0x" || BigInt(v) === 0n ? "0x" : ethers.toBeArray(BigInt(v)));
    const encodeRlpHeader = (b: any) => {
      const fields: any[] = [
        b.parentHash, b.sha3Uncles, b.miner, b.stateRoot, b.transactionsRoot,
        b.receiptsRoot, b.logsBloom, toQ(b.difficulty), toQ(b.number),
        toQ(b.gasLimit), toQ(b.gasUsed), toQ(b.timestamp), b.extraData, b.mixHash, b.nonce,
      ];
      if (b.baseFeePerGas !== undefined && b.baseFeePerGas !== null) fields.push(toQ(b.baseFeePerGas));
      if (b.withdrawalsRoot !== undefined && b.withdrawalsRoot !== null) fields.push(b.withdrawalsRoot);
      if (b.blobGasUsed !== undefined && b.blobGasUsed !== null) fields.push(toQ(b.blobGasUsed));
      if (b.excessBlobGas !== undefined && b.excessBlobGas !== null) fields.push(toQ(b.excessBlobGas));
      if (b.parentBeaconBlockRoot !== undefined && b.parentBeaconBlockRoot !== null) fields.push(b.parentBeaconBlockRoot);
      if (b.requestsHash !== undefined && b.requestsHash !== null) fields.push(b.requestsHash);
      return ethers.encodeRlp(fields);
    };
    const rawB = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB), false]);
    const rawB1 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB + 1), false]);
    const rawB2 = await ethers.provider.send("eth_getBlockByNumber", [ethers.toQuantity(blkB + 2), false]);
    const rlpHeaders = [encodeRlpHeader(rawB), encodeRlpHeader(rawB1), encodeRlpHeader(rawB2)];

    const sszBranch = (leaves: Uint8Array[], targetIdx: number) => {
      const branch: string[] = [];
      let idx = targetIdx;
      let layer = leaves.slice();
      while (layer.length > 1) {
        branch.push(ethers.hexlify(layer[idx ^ 1]));
        const nxt: Uint8Array[] = [];
        for (let j = 0; j < layer.length; j += 2) nxt.push(pairSha(layer[j], layer[j + 1]));
        layer = nxt;
        idx >>= 1;
      }
      return { root: layer[0], gindex: BigInt(leaves.length + targetIdx), branch };
    };
    const makeBlsAtt = (quorumCount: number, corruptSig = false, corruptBranch = false) => {
      const epLeaves = Array.from({ length: 32 }, (_, k) => sha256(ethers.toUtf8Bytes(`bls-body-${k}`)));
      epLeaves[18] = ethers.getBytes(rawB2.stateRoot);
      epLeaves[22] = u64Le32(BigInt(blkB + 2));
      epLeaves[28] = ethers.getBytes(rawB2.hash);
      const st = sszBranch(epLeaves, 18);
      const bn = sszBranch(epLeaves, 22);
      const bh = sszBranch(epLeaves, 28);
      if (corruptBranch) st.branch[0] = ethers.id("BROKEN_SSZ_BRANCH");

      const bits64 = new Uint8Array(64);
      let sumSk = 0n;
      for (let i = 0; i < quorumCount; i++) {
        bits64[i >> 3] |= 1 << (i & 7);
        sumSk = (sumSk + sks[i]) % BLS_FR;
      }
      const slot = BigInt(8_800_000 + blkB + 2);
      const proposerIndex = 42n;
      const parentRoot = ethers.getBytes(ethers.id("bls-parent"));
      const stateRootB = ethers.getBytes(ethers.id("bls-state"));
      const domainBytes = ethers.getBytes(ethers.id("DOMAIN_SYNC_COMMITTEE_TEST"));
      const hdrRoot = pairSha(
        pairSha(pairSha(u64Le32(slot), u64Le32(proposerIndex)), pairSha(parentRoot, stateRootB)),
        pairSha(pairSha(st.root, new Uint8Array(32)), pairSha(new Uint8Array(32), new Uint8Array(32)))
      );
      const signingRoot = pairSha(hdrRoot, domainBytes);
      const sigScalar = corruptSig ? (sumSk + 12345n) % BLS_FR : sumSk;
      const sigPt = bls12_381.G2.hashToCurve(signingRoot, { DST: ETH_DST }).multiply(sigScalar);

      return {
        slot,
        proposerIndex,
        parentRoot: ethers.hexlify(parentRoot),
        beaconStateRoot: ethers.hexlify(stateRootB),
        bodyRoot: ethers.hexlify(st.root),
        syncCommitteeDomain: ethers.hexlify(domainBytes),
        executionBlockNumber: BigInt(blkB + 2),
        executionBlockHash: rawB2.hash,
        executionStateRoot: rawB2.stateRoot,
        stateRootGIndex: st.gindex,
        stateRootBranch: st.branch,
        blockHashGIndex: bh.gindex,
        blockHashBranch: bh.branch,
        blockNumberGIndex: bn.gindex,
        blockNumberBranch: bn.branch,
        syncCommitteeBits64: ethers.hexlify(bits64),
        pubkeysUncompressed: ethers.hexlify(unpacked),
        committeeAggPubkey48: ethers.hexlify(aggPk48),
        aggregateSignature256: ethers.hexlify(encG2(sigPt)),
      };
    };

    // Negative gate 1: 341/512 quorum MUST revert with BlsQuorumNotMet
    await expect(
      lightClient.submitBeaconBls12381HeaderChain(rlpHeaders, 0, makeBlsAtt(341))
    ).to.be.revertedWithCustomError(lightClient, "BlsQuorumNotMet");

    // Negative gate 2: corrupted SSZ execution branch MUST revert with BlsExecutionSszProofFailed
    await expect(
      lightClient.submitBeaconBls12381HeaderChain(rlpHeaders, 0, makeBlsAtt(342, false, true))
    ).to.be.revertedWithCustomError(lightClient, "BlsExecutionSszProofFailed");

    // Negative gate 3: forged aggregate BLS12-381 signature MUST revert with BlsPairingCheckFailed
    await expect(
      lightClient.submitBeaconBls12381HeaderChain(rlpHeaders, 0, makeBlsAtt(342, true, false))
    ).to.be.revertedWithCustomError(lightClient, "BlsPairingCheckFailed");

    // Positive: 342/512 mainnet BLS12-381 + RFC 9380 + SSZ + RLP K_ETH=3 succeeds!
    await expect(
      lightClient.submitBeaconBls12381HeaderChain(rlpHeaders, 0, makeBlsAtt(342))
    ).to.emit(lightClient, "BeaconBlsCheckpointFinalized");

    const lcInfo = await lightClient.getFinalizedBlockInfo(blkB, rawB.hash);
    expect(lcInfo.finalized).to.equal(true);
    expect(lcInfo.stateRoot).to.equal(rawB.stateRoot);

    const network = await ethers.provider.getNetwork();
    const issuerSig = await issuerAdmin.signTypedData(
      {
        name: "RWACrossChainSettlementEscrow",
        version: "1",
        chainId: network.chainId,
        verifyingContract: escrowAddr,
      },
      {
        VersionedTradeDecision: [
          { name: "tradeId", type: "bytes32" },
          { name: "buyer", type: "address" },
          { name: "seller", type: "address" },
          { name: "usdcAmount", type: "uint256" },
          { name: "authorityEpoch", type: "uint256" },
          { name: "decision", type: "uint8" },
        ],
      },
      { tradeId, buyer: buyer.address, seller: seller.address, usdcAmount, authorityEpoch: epoch, decision: 1 }
    );
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const baseSlot = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeId, 7n]));
    const epochSlot = ethers.toBeHex(BigInt(baseSlot) + 1n, 32);
    const mptProof = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [baseSlot, epochSlot],
      ethers.toQuantity(blkB),
    ]);
    await expect(
      escrow.connect(attacker).paySellerWithMptProof(tradeId, epoch, ethers.id("ev-bls-ok"), [issuerSig], {
        ethBlockNumber: blkB,
        accountProof: mptProof.accountProof,
        committedSlotProof: mptProof.storageProof[0].proof,
        commitEpochSlotProof: mptProof.storageProof[1].proof,
      })
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeId)).outcome).to.equal(1);
    void contractsRoot;
  });

  it("On-chain HOLD_REVIEW checkpointing: records Guard/Proof/Quorum hold state before escalation and clears active flag upon settlement", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const escrowAddr = await escrow.getAddress();
    const tradeId = ethers.id("TRADE-HOLD-CKPT-001");
    const epoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).authorizeOrder(tradeId, buyer.address, seller.address, shares, usdcAmount, 2);
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount);
    await escrow.connect(buyer).fundEscrow(tradeId, seller.address, usdcAmount, 2, epoch);

    const ruleUnfinalized = ethers.id("R-HOLD-UNFUNDED-OR-UNFINALIZED");
    const ev1 = ethers.id("hold-ev-1");
    await expect(
      escrow.connect(attacker).recordHoldReview(tradeId, epoch, ruleUnfinalized, ev1)
    ).to.be.revertedWith("Escrow: caller is not settlementGuard");

    await expect(
      escrow.connect(guard).recordHoldReview(tradeId, epoch, ruleUnfinalized, ev1)
    ).to.emit(escrow, "HoldReviewRecorded");

    let hr = await escrow.getHoldReview(tradeId);
    expect(hr.active).to.equal(true);
    expect(hr.holdCount).to.equal(1n);
    expect(hr.holdEpoch).to.equal(epoch);
    expect((await escrow.getEscrow(tradeId)).state).to.equal(1); // HELD

    // Permissionless issuer EIP-712 HOLD_REVIEW checkpoint at bumped epoch
    await registry.connect(issuerAdmin).recordTradeDecision(tradeId, 0, "Compliance hold review");
    const holdEpoch2 = await registry.authorityEpoch();
    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: escrowAddr,
    };
    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };
    const holdSig2 = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: holdEpoch2,
      decision: 0, // DECISION_HOLD_REVIEW
    });
    const badCommitSig = await issuerAdmin.signTypedData(domain, decisionTypes, {
      tradeId,
      buyer: buyer.address,
      seller: seller.address,
      usdcAmount,
      authorityEpoch: holdEpoch2,
      decision: 1, // COMMIT_AUTHORIZED cannot spoof HOLD_REVIEW
    });

    await expect(
      escrow.connect(attacker).recordHoldReviewWithProof(
        tradeId,
        holdEpoch2,
        ethers.id("R-HOLD-UNRESOLVED"),
        ethers.id("hold-ev-2"),
        badCommitSig
      )
    ).to.be.revertedWith("Escrow: invalid issuer sig");

    await expect(
      escrow.connect(attacker).recordHoldReviewWithProof(
        tradeId,
        holdEpoch2,
        ethers.id("R-HOLD-UNRESOLVED"),
        ethers.id("hold-ev-2"),
        holdSig2
      )
    ).to.emit(escrow, "HoldReviewRecorded");

    // Non-monotonic downgrade back to orderEpoch must revert
    await expect(
      escrow.connect(guard).recordHoldReview(tradeId, epoch, ruleUnfinalized, ev1)
    ).to.be.revertedWith("Escrow: hold epoch");

    hr = await escrow.getHoldReview(tradeId);
    expect(hr.active).to.equal(true);
    expect(hr.holdCount).to.equal(2n);
    expect(hr.holdEpoch).to.equal(holdEpoch2);

    // Quorum hold checkpoint also succeeds
    const signers = await ethers.getSigners();
    const committee = [issuerAdmin, signers[5], signers[6]].sort((a, b) =>
      a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
    );
    await escrow.setIssuerCommittee(
      committee.map((s) => s.address),
      2
    );
    const holdEpoch3 = holdEpoch2 + 1n;
    const quorumSigs = await Promise.all(
      committee.slice(0, 2).map((s) =>
        s.signTypedData(domain, decisionTypes, {
          tradeId,
          buyer: buyer.address,
          seller: seller.address,
          usdcAmount,
          authorityEpoch: holdEpoch3,
          decision: 0,
        })
      )
    );
    await expect(
      escrow.connect(attacker).recordHoldReviewWithQuorum(
        tradeId,
        holdEpoch3,
        ethers.id("R-HOLD-QUORUM"),
        ethers.id("hold-ev-3"),
        quorumSigs
      )
    ).to.emit(escrow, "HoldReviewRecorded");

    // Subsequent Guard payout clears `active` flag while preserving `holdCount == 3`
    await escrow.connect(guard).paySeller(tradeId, holdEpoch3, ethers.id("ev-final-pay"));
    hr = await escrow.getHoldReview(tradeId);
    expect(hr.active).to.equal(false);
    expect(hr.holdCount).to.equal(3n);
    expect(hr.holdEpoch).to.equal(holdEpoch3);

    // Post-terminal hold checkpoint is blocked cleanly (S1)
    await expect(
      escrow.connect(guard).recordHoldReview(tradeId, holdEpoch3, ruleUnfinalized, ev1)
    ).to.be.revertedWith("Escrow: position not HELD");
  });

  it("On-chain policyMode gating: validates fundEscrow bounds and blocks unversioned Policy A/B positions from Policy C proof entrypoints", async function () {
    const { registry, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);

    const escrowAddr = await escrow.getAddress();
    const epoch = await registry.authorityEpoch();
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount * 3n);

    // Invalid policyMode >= 3 must revert cleanly on fundEscrow
    await expect(
      escrow.connect(buyer).fundEscrow(ethers.id("TRADE-BAD-MODE"), seller.address, usdcAmount, 3, epoch)
    ).to.be.revertedWith("Escrow: policyMode");

    // Policy B (policyMode = 1) permits onlyGuard settlement, rejects Policy C EIP-712 proof settlement
    const tradeB = ethers.id("TRADE-MODE-B-GUARD");
    await registry.connect(issuerAdmin).authorizeOrder(tradeB, buyer.address, seller.address, shares, usdcAmount, 1);
    await escrow.connect(buyer).fundEscrow(tradeB, seller.address, usdcAmount, 1, epoch);

    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: escrowAddr,
    };
    const fakeSig = await issuerAdmin.signTypedData(
      domain,
      {
        VersionedTradeDecision: [
          { name: "tradeId", type: "bytes32" },
          { name: "buyer", type: "address" },
          { name: "seller", type: "address" },
          { name: "usdcAmount", type: "uint256" },
          { name: "authorityEpoch", type: "uint256" },
          { name: "decision", type: "uint8" },
        ],
      },
      {
        tradeId: tradeB,
        buyer: buyer.address,
        seller: seller.address,
        usdcAmount,
        authorityEpoch: epoch,
        decision: 0,
      }
    );

    await expect(
      escrow.connect(attacker).recordHoldReviewWithProof(
        tradeB,
        epoch,
        ethers.id("R-HOLD-UNRESOLVED"),
        ethers.id("ev-b-hold"),
        fakeSig
      )
    ).to.be.revertedWithCustomError(escrow, "EscrowInvalidPolicyMode");

    await expect(
      escrow.connect(attacker).paySellerWithProof(
        tradeB,
        epoch,
        epoch,
        10n,
        ethers.id("blk-10"),
        ethers.id("ev-b-pay"),
        fakeSig,
        fakeSig
      )
    ).to.be.revertedWithCustomError(escrow, "EscrowInvalidPolicyMode");

    // Equal-footing centralized Guard path settles Policy B cleanly
    await expect(
      escrow.connect(guard).paySeller(tradeB, epoch, ethers.id("ev-b-guard-pay"))
    ).to.emit(escrow, "OnChainReceipt");
    expect((await escrow.getReceipt(tradeB)).outcome).to.equal(1);
  });

  async function createEip712Signer(
    escrow: CrossChainSettlementEscrow,
    issuerAdmin: any,
    witnessSigner: any
  ) {
    const network = await ethers.provider.getNetwork();
    const domain = {
      name: "RWACrossChainSettlementEscrow",
      version: "1",
      chainId: network.chainId,
      verifyingContract: await escrow.getAddress(),
    };
    const decisionTypes = {
      VersionedTradeDecision: [
        { name: "tradeId", type: "bytes32" },
        { name: "buyer", type: "address" },
        { name: "seller", type: "address" },
        { name: "usdcAmount", type: "uint256" },
        { name: "authorityEpoch", type: "uint256" },
        { name: "decision", type: "uint8" },
      ],
    };
    const commitTypes = {
      EthereumCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "commitEpoch", type: "uint256" },
        { name: "commitBlock", type: "uint256" },
        { name: "commitBlockHash", type: "bytes32" },
      ],
    };
    const nonCommitTypes = {
      EthereumNonCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "checkedBlock", type: "uint256" },
        { name: "checkedBlockHash", type: "bytes32" },
        { name: "committed", type: "bool" },
      ],
    };
    const rootTypes = {
      L1StateRootAttestation: [
        { name: "ethBlockNumber", type: "uint256" },
        { name: "blockHash", type: "bytes32" },
        { name: "stateRoot", type: "bytes32" },
        { name: "attestedHeadBlock", type: "uint256" },
        { name: "attestedHeadBlockHash", type: "bytes32" },
      ],
    };

    return {
      signDecision: (
        tradeId: string,
        buyerAddr: string,
        sellerAddr: string,
        usdcAmount: bigint,
        authorityEpoch: bigint,
        decision: number
      ) =>
        issuerAdmin.signTypedData(domain, decisionTypes, {
          tradeId,
          buyer: buyerAddr,
          seller: sellerAddr,
          usdcAmount,
          authorityEpoch,
          decision,
        }),
      signCommit: (tradeId: string, commitEpoch: bigint, commitBlock: bigint, commitBlockHash: string) =>
        witnessSigner.signTypedData(domain, commitTypes, {
          tradeId,
          commitEpoch,
          commitBlock,
          commitBlockHash,
        }),
      signNonCommit: (tradeId: string, checkedBlock: bigint, checkedBlockHash: string) =>
        witnessSigner.signTypedData(domain, nonCommitTypes, {
          tradeId,
          checkedBlock,
          checkedBlockHash,
          committed: false,
        }),
      signStateRoot: (
        ethBlockNumber: bigint,
        blockHash: string,
        stateRoot: string,
        attestedHeadBlock: bigint,
        attestedHeadBlockHash: string
      ) =>
        witnessSigner.signTypedData(domain, rootTypes, {
          ethBlockNumber,
          blockHash,
          stateRoot,
          attestedHeadBlock,
          attestedHeadBlockHash,
        }),
    };
  }

  it("RQ3 3-Policy dual-chain override & revocation: Policy A leaks S4, Policy B leaks S3 on temp-hold override, Policy C enforces hold then settles", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await fundShare.connect(issuerAdmin).mint(seller.address, shares * 3n);
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);
    await escrow.setL1FinalityConfig(1, 1, 0, ethers.ZeroAddress, false);
    const signerHelper = await createEip712Signer(escrow, issuerAdmin, guard);

    const escrowAddr = await escrow.getAddress();
    const orderEpoch = await registry.authorityEpoch();
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount * 3n);

    const tradeA = ethers.id("RQ3-CONTRACT-3WAY-OVR-A");
    const tradeB = ethers.id("RQ3-CONTRACT-3WAY-OVR-B");
    const tradeC = ethers.id("RQ3-CONTRACT-3WAY-OVR-C");

    for (const [tid, mode] of [
      [tradeA, 0],
      [tradeB, 1],
      [tradeC, 2],
    ] as const) {
      await registry.connect(issuerAdmin).authorizeOrder(tid, buyer.address, seller.address, shares, usdcAmount, mode);
      await escrow.connect(buyer).fundEscrow(tid, seller.address, usdcAmount, mode, orderEpoch);
    }

    // Mid-transfer temporary suspension + Policy C HOLD_REVIEW checkpoint on-chain
    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Temporary compliance hold");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 0, "Compliance hold review");
    const holdEpoch = await registry.authorityEpoch();
    const holdSigC = await signerHelper.signDecision(tradeC, buyer.address, seller.address, usdcAmount, holdEpoch, 0);
    await expect(
      escrow.connect(attacker).recordHoldReviewWithProof(
        tradeC,
        holdEpoch,
        ethers.id("R-HOLD-UNRESOLVED"),
        ethers.id("ev-hold-c"),
        holdSigC
      )
    ).to.emit(escrow, "HoldReviewRecorded");

    // 1. Policy A ignores suspension -> commits shares on L1 AND settles PAID on Polygon without override (S4 failure!)
    const buyerUsdcAfterFund = await usdc.balanceOf(buyer.address);
    const sellerUsdcBefore = await usdc.balanceOf(seller.address);
    await fundShare.connect(seller).executeTradeTransfer(tradeA);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares);
    await escrow.connect(guard).paySeller(tradeA, orderEpoch, ethers.id("ev-a-s4-pay"));
    expect((await escrow.getEscrow(tradeA)).state).to.equal(2); // PAID (S4 leaked!)

    // 2. Policy B blocks L1 transfer while held -> unversioned Guard refunds buyer USDC prematurely
    await expect(
      fundShare.connect(seller).executeTradeTransfer(tradeB)
    ).to.be.revertedWith("PolicyB: buyer ineligible at transfer time");
    await escrow.connect(guard).refundBuyer(tradeB, holdEpoch, ethers.id("ev-b-premature-refund"));
    expect((await escrow.getEscrow(tradeB)).state).to.equal(3); // REFUNDED
    expect(await usdc.balanceOf(buyer.address)).to.equal(buyerUsdcAfterFund + usdcAmount);

    // 3. Policy C rejects execution while HELD and blocks HOLD_REVIEW sig from settling pay/refund
    await expect(
      fundShare.connect(seller).executeTradeTransfer(tradeC)
    ).to.be.revertedWith("PolicyC: trade decision not COMMIT_AUTHORIZED");
    expect((await escrow.getHoldReview(tradeC)).active).to.equal(true);
    expect((await escrow.getEscrow(tradeC)).state).to.equal(1); // HELD

    // Issuer clears temporary suspension -> records bumped-epoch COMMIT_AUTHORIZED for Policy C
    await registry.connect(issuerAdmin).setEligibility(buyer.address, true, "Temporary hold cleared");
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 1, "Override COMMIT_AUTHORIZED");
    const overrideEpoch = await registry.authorityEpoch();

    // Policy B S3 split-brain on-chain: L1 ignores Polygon's prior REFUNDED state and transfers shares to buyer!
    await fundShare.connect(seller).executeTradeTransfer(tradeB);
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares * 2n);
    expect((await escrow.getEscrow(tradeB)).state).to.equal(3); // Buyer kept BOTH REFUNDED USDC and tradeB shares!

    // Policy C executes cleanly after higher-epoch override and settles via paySellerWithProof
    const txC = await fundShare.connect(seller).executeTradeTransfer(tradeC);
    const rcptC = await txC.wait();
    const blkC = await ethers.provider.getBlock(rcptC!.blockNumber);
    const rootSigC = await signerHelper.signStateRoot(
      BigInt(rcptC!.blockNumber),
      blkC!.hash!,
      ethers.id("root-c-ovr"),
      BigInt(rcptC!.blockNumber),
      blkC!.hash!
    );
    await escrow.submitL1StateRootWithQuorum(
      rcptC!.blockNumber,
      blkC!.hash!,
      ethers.id("root-c-ovr"),
      rcptC!.blockNumber,
      blkC!.hash!,
      [rootSigC]
    );
    const commitAuthSigC = await signerHelper.signDecision(
      tradeC,
      buyer.address,
      seller.address,
      usdcAmount,
      overrideEpoch,
      1
    );
    const commitAttC = await signerHelper.signCommit(
      tradeC,
      overrideEpoch,
      BigInt(rcptC!.blockNumber),
      blkC!.hash!
    );
    await escrow.connect(attacker).paySellerWithProof(
      tradeC,
      overrideEpoch,
      overrideEpoch,
      rcptC!.blockNumber,
      blkC!.hash!,
      ethers.id("ev-c-ovr-pay"),
      commitAuthSigC,
      commitAttC
    );
    expect(await fundShare.balanceOf(buyer.address)).to.equal(shares * 3n);
    expect((await escrow.getEscrow(tradeC)).state).to.equal(2); // PAID
    expect((await escrow.getHoldReview(tradeC)).active).to.equal(false);
    expect(await usdc.balanceOf(seller.address)).to.equal(sellerUsdcBefore + usdcAmount * 2n);
  });

  it("RQ3 3-Policy unfinalized-window & post-commit S3: Policy A/B lack L1 finality & non-commit guards while Policy C blocks S2 and S3", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await fundShare.connect(issuerAdmin).mint(seller.address, shares * 3n);
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);
    await escrow.setL1FinalityConfig(3, 1, 0, ethers.ZeroAddress, false);
    const signerHelper = await createEip712Signer(escrow, issuerAdmin, guard);

    const escrowAddr = await escrow.getAddress();
    const orderEpoch = await registry.authorityEpoch();
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount * 3n);

    const tradeA = ethers.id("RQ3-CONTRACT-UNFIN-A");
    const tradeB = ethers.id("RQ3-CONTRACT-UNFIN-B");
    const tradeC = ethers.id("RQ3-CONTRACT-UNFIN-C");

    for (const [tid, mode] of [
      [tradeA, 0],
      [tradeB, 1],
      [tradeC, 2],
    ] as const) {
      await registry.connect(issuerAdmin).authorizeOrder(tid, buyer.address, seller.address, shares, usdcAmount, mode);
      await escrow.connect(buyer).fundEscrow(tid, seller.address, usdcAmount, mode, orderEpoch);
    }

    // Policy B & C commit shares on L1 (head only at commit block -> < K_ETH = 3), while tradeA has NO commit on-chain
    await fundShare.connect(seller).executeTradeTransfer(tradeB);
    const txC = await fundShare.connect(seller).executeTradeTransfer(tradeC);
    const rcptC = await txC.wait();
    const blkC = await ethers.provider.getBlock(rcptC!.blockNumber);

    // 1. Policy C rejects pre-finality payout when L1 checkpoint has not reached K_ETH = 3 (S2 protected!)
    const paySigC = await signerHelper.signDecision(tradeC, buyer.address, seller.address, usdcAmount, orderEpoch, 1);
    const commitAttC = await signerHelper.signCommit(tradeC, orderEpoch, BigInt(rcptC!.blockNumber), blkC!.hash!);
    await expect(
      escrow.connect(attacker).paySellerWithProof(
        tradeC,
        orderEpoch,
        orderEpoch,
        rcptC!.blockNumber,
        blkC!.hash!,
        ethers.id("ev-c-pre-fin"),
        paySigC,
        commitAttC
      )
    ).to.be.revertedWithCustomError(escrow, "EscrowL1BlockNotFinalized");
    expect((await escrow.getEscrow(tradeC)).state).to.equal(1); // HELD

    // Meanwhile un-gated Guard Policy A pays PAID even with zero L1 share commit (S2!)
    await escrow.connect(guard).paySeller(tradeA, orderEpoch, ethers.id("ev-a-s2-early-pay"));
    expect((await escrow.getEscrow(tradeA)).state).to.equal(2);
    expect((await fundShare.getTradeCommit(tradeA)).committed).to.equal(false);

    // 2. Mid-window / post-commit buyer revocation + Policy C HOLD_REVIEW checkpoint
    await registry.connect(issuerAdmin).setEligibility(buyer.address, false, "Pending window / post-commit revocation");
    const revEpoch = await registry.authorityEpoch();
    await registry.connect(issuerAdmin).recordTradeDecision(tradeC, 0, "Pending window hold");
    const holdEpoch = await registry.authorityEpoch();
    const holdSigC = await signerHelper.signDecision(tradeC, buyer.address, seller.address, usdcAmount, holdEpoch, 0);
    await escrow.connect(attacker).recordHoldReviewWithProof(
      tradeC,
      holdEpoch,
      ethers.id("R-HOLD-UNFUNDED-OR-UNFINALIZED"),
      ethers.id("ev-c-unfin-hold"),
      holdSigC
    );

    // Policy B S3 split-brain in Solidity: Guard refunds tradeB AFTER L1 tradeCommits[tradeB].committed == true!
    const buyerUsdcBeforeBRefund = await usdc.balanceOf(buyer.address);
    await escrow.connect(guard).refundBuyer(tradeB, revEpoch, ethers.id("ev-b-s3-refund"));
    expect((await fundShare.getTradeCommit(tradeB)).committed).to.equal(true);
    expect((await escrow.getEscrow(tradeB)).state).to.equal(3); // REFUNDED while committed on L1!
    expect(await usdc.balanceOf(buyer.address)).to.equal(buyerUsdcBeforeBRefund + usdcAmount);

    // Advance L1 by 2 blocks -> depth = 3 >= K_ETH = 3; finalize checkpoint
    await ethers.provider.send("hardhat_mine", ["0x2"]);
    const headBlk = await ethers.provider.getBlock((await ethers.provider.getBlockNumber()));
    const rootSigC = await signerHelper.signStateRoot(
      BigInt(rcptC!.blockNumber),
      blkC!.hash!,
      ethers.id("root-c-fin"),
      BigInt(rcptC!.blockNumber + 2),
      headBlk!.hash!
    );
    await escrow.submitL1StateRootWithQuorum(
      rcptC!.blockNumber,
      blkC!.hash!,
      ethers.id("root-c-fin"),
      rcptC!.blockNumber + 2,
      headBlk!.hash!,
      [rootSigC]
    );

    // Policy C blocks a post-commit abort without witness non-commit attestation, then pays seller cleanly with preserved COMMIT_AUTHORIZED!
    const badAbortSigC = await signerHelper.signDecision(tradeC, buyer.address, seller.address, usdcAmount, holdEpoch, 2);
    await expect(
      escrow.connect(attacker).refundBuyerWithProof(
        tradeC,
        holdEpoch,
        rcptC!.blockNumber,
        blkC!.hash!,
        ethers.id("ev-c-forged-nc"),
        badAbortSigC,
        commitAttC
      )
    ).to.be.revertedWith("Escrow: invalid non-commit attestation");

    await escrow.connect(attacker).paySellerWithProof(
      tradeC,
      orderEpoch,
      orderEpoch,
      rcptC!.blockNumber,
      blkC!.hash!,
      ethers.id("ev-c-fin-pay"),
      paySigC,
      commitAttC
    );
    expect((await escrow.getEscrow(tradeC)).state).to.equal(2); // PAID (S2 & S3 preserved!)
    expect((await escrow.getHoldReview(tradeC)).active).to.equal(false);
  });

  it("RQ5 permissionless L1 orderExpiryBlock + reservation release and Policy A/B/C MPT timeout recovery without guard/custodian/issuer", async function () {
    const { registry, fundShare, usdc, escrow, issuerAdmin, buyer, seller, guard, attacker, shares, usdcAmount } =
      await deployFixture();
    await fundShare.connect(issuerAdmin).mint(seller.address, shares * 3n);
    await escrow.setL1ProofConfig(await fundShare.getAddress(), 7, ethers.ZeroAddress);
    await escrow.setTrustedSigners(issuerAdmin.address, guard.address);
    await escrow.setL1FinalityConfig(2, 1, 0, ethers.ZeroAddress, false);
    const signerHelper = await createEip712Signer(escrow, issuerAdmin, guard);
    const escrowAddr = await escrow.getAddress();
    const fundShareAddr = await fundShare.getAddress();
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const epoch = await registry.authorityEpoch();
    await usdc.connect(buyer).approve(escrowAddr, usdcAmount * 3n);

    // 1. Silent issuer + silent seller: permissionless expireOrderOnTimeout cancels L1 & releases reservation
    const tradeExp = ethers.id("RQ5-L1-PERM-EXPIRY");
    await registry.connect(issuerAdmin).authorizeOrderWithExpiry(
      tradeExp,
      buyer.address,
      seller.address,
      shares,
      usdcAmount,
      2,
      5
    );
    await fundShare.connect(seller).reserveSharesForTrade(tradeExp);
    await escrow.connect(buyer).fundEscrow(tradeExp, seller.address, usdcAmount, 2, epoch);
    expect(await fundShare.reservedByTrade(tradeExp)).to.equal(shares);

    await expect(registry.connect(attacker).expireOrderOnTimeout(tradeExp)).to.be.revertedWith(
      "IssuerAuthorityRegistry: order expiry active"
    );
    await expect(fundShare.connect(attacker).releaseTradeReservation(tradeExp)).to.be.revertedWith(
      "TokenizedFundShare: unauthorized releaser"
    );

    await ethers.provider.send("hardhat_mine", ["0x5"]);
    // Permissionless L1 cancel & share reservation release with issuer + seller offline!
    await expect(registry.connect(attacker).expireOrderOnTimeout(tradeExp)).to.emit(
      registry,
      "OrderCancelledByTimeout"
    );
    expect(await registry.orderCancelled(tradeExp)).to.equal(true);
    await expect(fundShare.connect(attacker).releaseTradeReservation(tradeExp)).to.emit(
      fundShare,
      "SharesReservationReleased"
    );
    expect(await fundShare.reservedByTrade(tradeExp)).to.equal(0n);
    await expect(fundShare.connect(seller).executeTradeTransfer(tradeExp)).to.be.revertedWith(
      "TokenizedFundShare: order cancelled by timeout"
    );

    // 2. Policy A (mode=0) & Policy B (mode=1) halted settlementGuard: permissionless MPT timeout recovery
    const tradeModeAPay = ethers.id("RQ5-MODEA-OFFLINE-GUARD-PAY");
    const tradeModeBRefund = ethers.id("RQ5-MODEB-OFFLINE-GUARD-REF");
    await registry.connect(issuerAdmin).authorizeOrder(tradeModeAPay, buyer.address, seller.address, shares, usdcAmount, 0);
    await escrow.connect(buyer).fundEscrow(tradeModeAPay, seller.address, usdcAmount, 0, epoch);
    await registry.connect(issuerAdmin).authorizeOrderWithExpiry(tradeModeBRefund, buyer.address, seller.address, shares, usdcAmount, 1, 3);
    await escrow.connect(buyer).fundEscrow(tradeModeBRefund, seller.address, usdcAmount, 1, epoch);

    // Mode A commits shares on L1, then Guard dies
    const txA = await fundShare.connect(seller).executeTradeTransfer(tradeModeAPay);
    const rcptA = await txA.wait();
    const blkA = await ethers.provider.send("eth_getBlockByNumber", [
      ethers.toQuantity(rcptA!.blockNumber),
      false,
    ]);
    await ethers.provider.send("hardhat_mine", ["0x14"]); // > holdTimeoutBlocks & > L1 finality & > expiry
    const headBlk = await ethers.provider.getBlock(await ethers.provider.getBlockNumber());

    const rootSig = await signerHelper.signStateRoot(
      BigInt(rcptA!.blockNumber),
      blkA.hash,
      blkA.stateRoot,
      BigInt(headBlk!.number),
      headBlk!.hash!
    );
    await escrow.connect(attacker).submitL1StateRootWithQuorum(
      rcptA!.blockNumber,
      blkA.hash,
      blkA.stateRoot,
      headBlk!.number,
      headBlk!.hash!,
      [rootSig]
    );

    await escrow.connect(attacker).escalateHoldTimeout(tradeModeAPay);
    await escrow.connect(attacker).escalateHoldTimeout(tradeModeBRefund);

    const slotA = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeModeAPay, 7n]));
    const slotAEpoch = ethers.toBeHex(BigInt(slotA) + 1n, 32);
    const inclProofA = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [slotA, slotAEpoch],
      ethers.toQuantity(rcptA!.blockNumber),
    ]);
    await expect(
      escrow.connect(attacker).paySellerWithMptTimeoutRecovery(tradeModeAPay, ethers.id("ev-perm-a-pay"), {
        ethBlockNumber: rcptA!.blockNumber,
        accountProof: inclProofA.accountProof,
        committedSlotProof: inclProofA.storageProof[0].proof,
        commitEpochSlotProof: inclProofA.storageProof[1].proof,
      })
    ).to.emit(escrow, "CustodianRecoveryExecuted");
    expect((await escrow.getEscrow(tradeModeAPay)).state).to.equal(2); // PAID without guard/custodian!

    // Policy B expires L1 permissionlessly, then attacker settles REFUNDED via MPT exclusion without guard/custodian!
    await registry.connect(attacker).expireOrderOnTimeout(tradeModeBRefund);
    const slotB = ethers.keccak256(coder.encode(["bytes32", "uint256"], [tradeModeBRefund, 7n]));
    const exclProofB = await ethers.provider.send("eth_getProof", [
      fundShareAddr,
      [slotB],
      ethers.toQuantity(rcptA!.blockNumber),
    ]);
    await expect(
      escrow.connect(attacker).refundBuyerWithMptTimeoutExclusion(
        tradeModeBRefund,
        epoch,
        rcptA!.blockNumber,
        ethers.id("ev-perm-b-ref"),
        exclProofB.accountProof,
        exclProofB.storageProof[0].proof
      )
    ).to.emit(escrow, "CustodianRecoveryExecuted");
    expect((await escrow.getEscrow(tradeModeBRefund)).state).to.equal(3); // REFUNDED without guard/custodian!
  });
});
