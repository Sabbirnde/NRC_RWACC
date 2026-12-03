import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSavedTestnetCalibration } from "../testnet-telemetry.js";
import { runTestnetCalibratedComparison } from "../stochastic-sweeps.js";

describe("Empirical Testnet Calibration (Sepolia <-> Polygon Amoy)", () => {
  it("calibrates E1-E3 sweeps using saved live Sepolia & Amoy telemetry artifact", () => {
    const cal = loadSavedTestnetCalibration();
    assert.ok(cal, "empirical-calibration.json should exist from live probe");
    assert.equal(cal.sepolia.chainId, 11155111);
    assert.equal(cal.amoy.chainId, 80002);
    assert.ok(cal.sepolia.finalizedLagBlocks > 0);
    assert.ok(cal.sepolia.blockTimeMeanSec > 0);

    const regimes = runTestnetCalibratedComparison(cal, 250);
    assert.equal(regimes.length, 4);

    const localRegime = regimes.find((r) => r.regimeId === "LOCAL_DEV_SIM")!;
    const finRegime = regimes.find((r) => r.regimeId === "SEPOLIA_FINALIZED_AMOY_BOR")!;

    const polCLocal = localRegime.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
    const polCFin = finRegime.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH")!;
    const polBFin = finRegime.summaries.find((s) => s.protocol === "POLICY_B_TRANSFER_RECHECK")!;

    assert.equal(polCFin.safetyPassRate, 1);
    assert.ok(polBFin.safetyPassRate < 0.8);
    assert.ok(polCFin.meanSettlementSeconds > polCLocal.meanSettlementSeconds);
  });
});
