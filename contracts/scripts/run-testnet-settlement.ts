import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

/**
 * Live Sepolia <-> Polygon Amoy Policy C settlement & finality timing probe.
 * Requires config/deployments/sepolia.json, config/deployments/amoy.json, and funded keys in .env.
 */
async function main() {
  const root = path.resolve(__dirname, "..", "..");
  const sepoliaDepPath = path.join(root, "config", "deployments", "sepolia.json");
  const amoyDepPath = path.join(root, "config", "deployments", "amoy.json");
  if (!fs.existsSync(sepoliaDepPath) || !fs.existsSync(amoyDepPath)) {
    throw new Error(
      "Missing deployment files. Run 'npm run deploy:sepolia' and 'npm run deploy:amoy' first."
    );
  }

  const sepoliaDep = JSON.parse(fs.readFileSync(sepoliaDepPath, "utf8"));
  const amoyDep = JSON.parse(fs.readFileSync(amoyDepPath, "utf8"));

  const sepoliaUrl =
    process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const amoyUrl =
    process.env.AMOY_RPC_URL ?? "https://polygon-amoy-bor-rpc.publicnode.com";
  const issuerKey = process.env.ISSUER_PRIVATE_KEY ?? process.env.DEPLOYER_PRIVATE_KEY;
  if (!issuerKey) {
    throw new Error("Missing ISSUER_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY in .env");
  }
  const buyerKey = process.env.BUYER_PRIVATE_KEY ?? issuerKey;
  const sellerKey = process.env.SELLER_PRIVATE_KEY ?? issuerKey;
  const guardKey = process.env.GUARD_PRIVATE_KEY ?? issuerKey;

  const sepoliaProv = new ethers.JsonRpcProvider(sepoliaUrl);
  const amoyProv = new ethers.JsonRpcProvider(amoyUrl);

  const issuerSepolia = new ethers.Wallet(issuerKey, sepoliaProv);
  const sellerSepolia = new ethers.Wallet(sellerKey, sepoliaProv);
  const buyerAmoy = new ethers.Wallet(buyerKey, amoyProv);
  const guardAmoy = new ethers.Wallet(guardKey, amoyProv);

  const regArt = JSON.parse(
    fs.readFileSync(
      path.join(root, "contracts", "artifacts", "contracts", "ethereum", "IssuerAuthorityRegistry.sol", "IssuerAuthorityRegistry.json"),
      "utf8"
    )
  );
  const shareArt = JSON.parse(
    fs.readFileSync(
      path.join(root, "contracts", "artifacts", "contracts", "ethereum", "TokenizedFundShare.sol", "TokenizedFundShare.json"),
      "utf8"
    )
  );
  const escrowArt = JSON.parse(
    fs.readFileSync(
      path.join(root, "contracts", "artifacts", "contracts", "polygon", "CrossChainSettlementEscrow.sol", "CrossChainSettlementEscrow.json"),
      "utf8"
    )
  );

  const registry = new ethers.Contract(
    sepoliaDep.contracts.IssuerAuthorityRegistry.address,
    regArt.abi,
    issuerSepolia
  );
  const fundShare = new ethers.Contract(
    sepoliaDep.contracts.TokenizedFundShare.address,
    shareArt.abi,
    sellerSepolia
  );
  const escrow = new ethers.Contract(
    amoyDep.contracts.CrossChainSettlementEscrow.address,
    escrowArt.abi,
    guardAmoy
  );

  const tradeIdStr = `TESTNET-POLICY-C-${Date.now()}`;
  const tradeId = ethers.id(tradeIdStr);
  const shares = ethers.parseUnits("1", 18);
  const usdcAmt = ethers.parseUnits("100", 6);
  const sellerAddr = await sellerSepolia.getAddress();
  const buyerAddr = await buyerAmoy.getAddress();

  const tStart = Date.now();
  const orderEpoch = await registry.authorityEpoch();
  await (
    await registry.authorizeOrder(tradeId, buyerAddr, sellerAddr, shares, usdcAmt, 2)
  ).wait();
  await (
    await (escrow.connect(buyerAmoy) as ethers.Contract).fundEscrow(
      tradeId,
      sellerAddr,
      usdcAmt,
      2,
      orderEpoch
    )
  ).wait();

  const shareReceipt = await (await fundShare.executeTradeTransfer(tradeId)).wait();
  const commitBlock = Number(shareReceipt.blockNumber);
  const commitBlockObj = await sepoliaProv.getBlock(commitBlock);
  const tCommitted = Date.now();

  console.log(`[testnet-settlement] Share committed on Sepolia block ${commitBlock}. Waiting for real Beacon 'finalized' block...`);
  let finalizedBlockNum = 0;
  for (let i = 0; i < 150; i++) {
    const fin = await sepoliaProv.getBlock("finalized");
    if (fin && fin.number >= commitBlock) {
      finalizedBlockNum = fin.number;
      break;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  if (finalizedBlockNum === 0) {
    throw new Error("Timed out waiting for Sepolia finalized block");
  }
  const tFinalized = Date.now();

  const domain = {
    name: "RWACrossChainSettlementEscrow",
    version: "1",
    chainId: 80002,
    verifyingContract: await escrow.getAddress(),
  };
  const issuerSig = await issuerSepolia.signTypedData(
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
      buyer: buyerAddr,
      seller: sellerAddr,
      usdcAmount: usdcAmt,
      authorityEpoch: orderEpoch,
      decision: 1,
    }
  );
  const commitSig = await guardAmoy.signTypedData(
    domain,
    {
      EthereumCommitAttestation: [
        { name: "tradeId", type: "bytes32" },
        { name: "commitEpoch", type: "uint256" },
        { name: "commitBlock", type: "uint256" },
        { name: "commitBlockHash", type: "bytes32" },
      ],
    },
    {
      tradeId,
      commitEpoch: orderEpoch,
      commitBlock: BigInt(commitBlock),
      commitBlockHash: commitBlockObj?.hash ?? ethers.ZeroHash,
    }
  );

  const finalizedBlkObj = await sepoliaProv.getBlock(finalizedBlockNum);
  const rootWitnessSig = await guardAmoy.signTypedData(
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
      ethBlockNumber: BigInt(commitBlock),
      blockHash: commitBlockObj?.hash ?? ethers.ZeroHash,
      stateRoot: (commitBlockObj as any)?.stateRoot ?? ethers.ZeroHash,
      attestedHeadBlock: BigInt(finalizedBlockNum),
      attestedHeadBlockHash: finalizedBlkObj?.hash ?? ethers.ZeroHash,
    }
  );
  await (
    await escrow.submitL1StateRootWithQuorum(
      BigInt(commitBlock),
      commitBlockObj?.hash ?? ethers.ZeroHash,
      (commitBlockObj as any)?.stateRoot ?? ethers.ZeroHash,
      BigInt(finalizedBlockNum),
      finalizedBlkObj?.hash ?? ethers.ZeroHash,
      [rootWitnessSig]
    )
  ).wait();

  const evidenceHash = ethers.id(`sepolia-amoy-${tradeIdStr}`);
  const payReceipt = await (
    await escrow.paySellerWithProof(
      tradeId,
      orderEpoch,
      orderEpoch,
      BigInt(commitBlock),
      commitBlockObj?.hash ?? ethers.ZeroHash,
      evidenceHash,
      issuerSig,
      commitSig
    )
  ).wait();
  const tSettled = Date.now();

  const outDir = path.join(root, "artifacts", "testnet-telemetry");
  fs.mkdirSync(outDir, { recursive: true });
  const record = {
    tradeId: tradeIdStr,
    commitBlock,
    finalizedBlockAtConfirm: finalizedBlockNum,
    amoyReceiptBlock: payReceipt.blockNumber,
    amoyTxHash: payReceipt.hash,
    timingsMs: {
      commitMs: tCommitted - tStart,
      beaconFinalityWaitMs: tFinalized - tCommitted,
      amoyReleaseMs: tSettled - tFinalized,
      totalEndToEndMs: tSettled - tStart,
    },
  };
  fs.writeFileSync(
    path.join(outDir, "live-settlement-runs.json"),
    JSON.stringify(record, null, 2) + "\n",
    "utf8"
  );
  console.log("[testnet-settlement] Completed live Sepolia <-> Amoy settlement:", record);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
