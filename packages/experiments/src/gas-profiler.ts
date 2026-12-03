import { ethers } from "ethers";
import type { GasMetricsEntry, PolicyId, SettlementChannelMode } from "@rwa/shared";
import { SettlementCoordinator } from "@rwa/runtime";

export type GasBenchmarkChannel = "GUARD_RELAYED" | "EIP712_PROOF";

export interface PolicyGasProfile {
  policyId: PolicyId;
  channel: GasBenchmarkChannel;
  scenario: string;
  ethereumGas: number;
  polygonGas: number;
  totalGas: number;
  operations: GasMetricsEntry[];
}

const SHARES = ethers.parseUnits("25", 18).toString();
const USDC = ethers.parseUnits("25000", 6).toString();

function summarizeGasProfile(
  policyId: PolicyId,
  channel: GasBenchmarkChannel,
  scenario: string,
  operations: GasMetricsEntry[]
): PolicyGasProfile {
  const ethereumGas = operations
    .filter((o) => o.chain === "ETHEREUM")
    .reduce((s, o) => s + o.gasUsed, 0);
  const polygonGas = operations
    .filter((o) => o.chain === "POLYGON_POS")
    .reduce((s, o) => s + o.gasUsed, 0);
  return {
    policyId,
    channel,
    scenario,
    ethereumGas,
    polygonGas,
    totalGas: ethereumGas + polygonGas,
    operations,
  };
}

async function profileHappyPath(
  policyId: PolicyId,
  channelMode: SettlementChannelMode,
  channelLabel: GasBenchmarkChannel,
  scenario: string
): Promise<PolicyGasProfile> {
  const coord = await SettlementCoordinator.create({
    settlementChannelMode: channelMode,
  });
  const tradeId = `GAS-HAPPY-${policyId}-${channelLabel}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: SHARES,
    usdcAmount: USDC,
  });
  await coord.bridge.executeShareTransfer(tradeId);
  await coord.bridge.mineBlocks(3, 3);
  const res = await coord.evaluateAndExecute(tradeId);
  if (res.chainState.escrowState !== "PAID") {
    throw new Error(`Expected PAID in happy gas profile ${tradeId}, got ${res.chainState.escrowState}`);
  }
  return summarizeGasProfile(policyId, channelLabel, scenario, coord.bridge.getGasMetrics());
}

async function profileMidFlightRevocationRefund(
  policyId: PolicyId,
  channelMode: SettlementChannelMode,
  channelLabel: GasBenchmarkChannel,
  scenario: string
): Promise<PolicyGasProfile> {
  const coord = await SettlementCoordinator.create({
    settlementChannelMode: channelMode,
  });
  const tradeId = `GAS-ABORT-${policyId}-${channelLabel}`;
  await coord.placeAndFundOrder({
    tradeId,
    policyId,
    shareAmount: SHARES,
    usdcAmount: USDC,
  });
  await coord.bridge.mineBlocks(0, 3);
  await coord.bridge.setBuyerEligibility(tradeId, false, "AML hit");
  if (policyId === "POLICY_C_VERSIONED_EPOCH") {
    await coord.bridge.recordTradeDecision(tradeId, "ABORT_FINAL", "Signed ABORT_FINAL");
  }
  await coord.bridge.mineBlocks(3, 0);
  const res = await coord.evaluateAndExecute(tradeId);
  if (res.chainState.escrowState !== "REFUNDED") {
    throw new Error(`Expected REFUNDED in abort gas profile ${tradeId}, got ${res.chainState.escrowState}`);
  }
  return summarizeGasProfile(policyId, channelLabel, scenario, coord.bridge.getGasMetrics());
}

export async function runGasProfiling(): Promise<PolicyGasProfile[]> {
  return [
    // Equal-footing Happy Path (all 3 policies via centralized onlyGuard channel)
    await profileHappyPath(
      "POLICY_A_ORDER_TIME",
      "GUARD_ONLY",
      "GUARD_RELAYED",
      "Happy Path (Guard Relayed)"
    ),
    await profileHappyPath(
      "POLICY_B_TRANSFER_RECHECK",
      "GUARD_ONLY",
      "GUARD_RELAYED",
      "Happy Path (Guard Relayed)"
    ),
    await profileHappyPath(
      "POLICY_C_VERSIONED_EPOCH",
      "GUARD_ONLY",
      "GUARD_RELAYED",
      "Happy Path (Guard Relayed)"
    ),
    // Permissionless Proof Channel overhead for Policy C
    await profileHappyPath(
      "POLICY_C_VERSIONED_EPOCH",
      "PROOF_REQUIRED",
      "EIP712_PROOF",
      "Happy Path (EIP-712 + Attestation Proof)"
    ),
    // Equal-footing Mid-Flight Revocation Refund (Guard Relayed B vs C) + Proof-Based C
    await profileMidFlightRevocationRefund(
      "POLICY_B_TRANSFER_RECHECK",
      "GUARD_ONLY",
      "GUARD_RELAYED",
      "Mid-Flight Revocation -> Refund (Guard Relayed)"
    ),
    await profileMidFlightRevocationRefund(
      "POLICY_C_VERSIONED_EPOCH",
      "GUARD_ONLY",
      "GUARD_RELAYED",
      "Mid-Flight Revocation -> ABORT_FINAL (Guard Relayed)"
    ),
    await profileMidFlightRevocationRefund(
      "POLICY_C_VERSIONED_EPOCH",
      "PROOF_REQUIRED",
      "EIP712_PROOF",
      "Mid-Flight Revocation -> ABORT_FINAL (EIP-712 Proof)"
    ),
  ];
}
