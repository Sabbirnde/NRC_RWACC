import fs from "node:fs";
import path from "node:path";
import { ethers } from "hardhat";

async function main() {
  const signers = await ethers.getSigners();
  if (signers.length === 0) {
    throw new Error(
      "No funded Sepolia account configured. Copy .env.example to .env and set DEPLOYER_PRIVATE_KEY / ISSUER_PRIVATE_KEY."
    );
  }
  const issuer = signers[0];
  const buyer = signers[1] ?? signers[0];
  const seller = signers[2] ?? signers[0];
  const net = await ethers.provider.getNetwork();

  console.log(`[deploy:sepolia] Chain ${net.chainId} (${net.name}), issuer=${issuer.address}`);

  const Registry = await ethers.getContractFactory("IssuerAuthorityRegistry", issuer);
  const registry = await Registry.deploy(issuer.address);
  await registry.waitForDeployment();
  const regTx = await registry.deploymentTransaction()?.wait();

  const FundShare = await ethers.getContractFactory("TokenizedFundShare", issuer);
  const fundShare = await FundShare.deploy(
    "Tokenized US Treasury & Money Market Fund Share",
    "tUSTB",
    issuer.address,
    await registry.getAddress()
  );
  await fundShare.waitForDeployment();
  const shareTx = await fundShare.deploymentTransaction()?.wait();

  const mintTx = await (
    await fundShare.mint(seller.address, ethers.parseUnits("1000", 18))
  ).wait();
  const kycTx = await (
    await registry.setEligibility(buyer.address, true, "Sepolia testnet KYC approved")
  ).wait();

  const outDir = path.resolve(__dirname, "..", "..", "config", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const artifact = {
    network: "sepolia",
    chainId: Number(net.chainId),
    deployedAtIso: new Date().toISOString(),
    issuerAdmin: issuer.address,
    buyer: buyer.address,
    seller: seller.address,
    contracts: {
      IssuerAuthorityRegistry: {
        address: await registry.getAddress(),
        txHash: regTx?.hash,
        blockNumber: regTx?.blockNumber,
        gasUsed: regTx?.gasUsed.toString(),
      },
      TokenizedFundShare: {
        address: await fundShare.getAddress(),
        txHash: shareTx?.hash,
        blockNumber: shareTx?.blockNumber,
        gasUsed: shareTx?.gasUsed.toString(),
      },
    },
    setupTxs: {
      mintGasUsed: mintTx?.gasUsed.toString(),
      setEligibilityGasUsed: kycTx?.gasUsed.toString(),
    },
  };

  const outPath = path.join(outDir, "sepolia.json");
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  console.log(`[deploy:sepolia] Saved deployment to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
