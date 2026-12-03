import { probeLiveTestnetTelemetry } from "./testnet-telemetry.js";

async function main() {
  console.log("[probe:testnet] Querying live Ethereum Sepolia + Beacon API + Polygon Amoy Bor & RootChainProxy...");
  const cal = await probeLiveTestnetTelemetry({ sampleBlocks: 15, saveToDisk: true });
  console.log("[probe:testnet] Sepolia telemetry:", cal.sepolia);
  console.log("[probe:testnet] Polygon Amoy telemetry:", cal.amoy);
  console.log("[probe:testnet] Saved artifacts/testnet-telemetry/empirical-calibration.json");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
