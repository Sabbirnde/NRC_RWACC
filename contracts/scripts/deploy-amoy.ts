import fs from "node:fs";
import path from "node:path";
import { ethers } from "hardhat";

async function main() {
  const signers = await ethers.getSigners();
  if (signers.length === 0) {
    throw new Error(
      "No funded Polygon Amoy account configured. Copy .env.example to .env and set DEPLOYER_PRIVATE_KEY / GUARD_PRIVATE_KEY."
    );
  }
  const deployer = signers[0];
  const buyer = signers[1] ?? signers[0];
  const guard = signers[3] ?? signers[0];
  const issuerSigner = signers[0];
  const net = await ethers.provider.getNetwork();

  console.log(`[deploy:amoy] Chain ${net.chainId} (${net.name}), deployer=${deployer.address}`);

  const MockUSDC = await ethers.getContractFactory("MockUSDC", deployer);
  const usdc = await MockUSDC.deploy();
  await usdc.waitForDeployment();
  const usdcTx = await usdc.deploymentTransaction()?.wait();

  const Escrow = await ethers.getContractFactory("CrossChainSettlementEscrow", deployer);
  const escrow = await Escrow.deploy(await usdc.getAddress(), guard.address);
  await escrow.waitForDeployment();
  const escrowTx = await escrow.deploymentTransaction()?.wait();

  const signerTx = await (
    await escrow.setTrustedSigners(issuerSigner.address, guard.address)
  ).wait();
  const mintTx = await (
    await usdc.mint(buyer.address, ethers.parseUnits("2000000", 6))
  ).wait();
  const approveTx = await (
    await (usdc.connect(buyer) as any).approve(
      await escrow.getAddress(),
      ethers.parseUnits("2000000", 6)
    )
  ).wait();

  const outDir = path.resolve(__dirname, "..", "..", "config", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const artifact = {
    network: "amoy",
    chainId: Number(net.chainId),
    deployedAtIso: new Date().toISOString(),
    deployer: deployer.address,
    buyer: buyer.address,
    trustedIssuerSigner: issuerSigner.address,
    trustedCheckpointWitness: guard.address,
    contracts: {
      MockUSDC: {
        address: await usdc.getAddress(),
        txHash: usdcTx?.hash,
        blockNumber: usdcTx?.blockNumber,
        gasUsed: usdcTx?.gasUsed.toString(),
      },
      CrossChainSettlementEscrow: {
        address: await escrow.getAddress(),
        txHash: escrowTx?.hash,
        blockNumber: escrowTx?.blockNumber,
        gasUsed: escrowTx?.gasUsed.toString(),
      },
    },
    setupTxs: {
      setTrustedSignersGas: signerTx?.gasUsed.toString(),
      mintGas: mintTx?.gasUsed.toString(),
      approveGas: approveTx?.gasUsed.toString(),
    },
  };

  const outPath = path.join(outDir, "amoy.json");
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  console.log(`[deploy:amoy] Saved deployment to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
