import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type {
  AcceptedDecisionRulesArtifact,
  SettlementConfig,
} from "./types.js";

const PolicyIdSchema = z.enum([
  "POLICY_A_ORDER_TIME",
  "POLICY_B_TRANSFER_RECHECK",
  "POLICY_C_VERSIONED_EPOCH",
]);

const ChainRouteSchema = z.object({
  name: z.string().min(1),
  chainId: z.number().int().positive(),
  simulationChainId: z.number().int().positive(),
  finalityDepthBlocks: z.number().int().min(1),
  productionFinalityDepthBlocks: z.number().int().min(1),
  blockTimeSeconds: z.number().int().positive(),
  escrowAssetSymbol: z.string().optional(),
  escrowAssetDecimals: z.number().int().optional(),
});

export const SettlementConfigSchema = z.object({
  version: z.string().min(1),
  fundTerms: z.object({
    fundId: z.string().min(1),
    fundName: z.string().min(1),
    shareSymbol: z.string().min(1),
    shareDecimals: z.number().int().min(0),
    minimumHoldingShares: z.string().min(1),
    transferRestrictions: z.object({
      requireKycWhitelist: z.boolean(),
      enforceEligibilityPolicy: z.boolean(),
    }),
  }),
  routeConfig: z.object({
    assetChain: ChainRouteSchema,
    escrowChain: ChainRouteSchema,
    messaging: z.object({
      allowOutOfOrderDelivery: z.boolean(),
      allowDuplicateDelivery: z.boolean(),
      maxHoldReviewWindowBlocks: z.number().int().positive(),
      requireIdempotentEscrowReceipt: z.boolean(),
    }),
  }),
  issuerPolicy: z.object({
    defaultPolicy: PolicyIdSchema,
    supportedPolicies: z.array(PolicyIdSchema).min(1),
    authorityModel: z.object({
      requireTradeIdBinding: z.boolean(),
      requireMonotonicAuthorityEpoch: z.boolean(),
      retroactiveRevocationAfterFinalizedCommitAllowed: z.boolean(),
      unresolvedDefaultsToHold: z.boolean(),
    }),
  }),
});

export const AcceptedDecisionRulesSchema = z.object({
  version: z.string().min(1),
  generatedAtIso: z.string().min(1),
  recommendedPolicy: PolicyIdSchema,
  sourceConfigVersion: z.string().min(1),
  finalityRequirements: z.object({
    ethereumFinalityDepthBlocks: z.number().int().min(1),
    polygonPosFinalityDepthBlocks: z.number().int().min(1),
    requireFinalizedCommitForPay: z.boolean(),
    requireFinalizedAbortAndNoShareCommitForRefund: z.boolean(),
  }),
  livenessConditions: z.object({
    requireBoundedChainFinality: z.boolean(),
    requireEventualMessageDelivery: z.boolean(),
    requireBoundedIssuerResolution: z.boolean(),
    maxHoldReviewWindowBlocks: z.number().int().positive(),
  }),
  tlcVerificationSummary: z.object({
    policyA: z.object({
      safetyPassed: z.boolean(),
      violatedProperties: z.array(z.string()),
      summary: z.string(),
    }),
    policyB: z.object({
      safetyPassed: z.boolean(),
      violatedProperties: z.array(z.string()),
      summary: z.string(),
    }),
    policyC: z.object({
      safetyPassed: z.boolean(),
      conditionalLivenessPassed: z.boolean(),
      verifiedProperties: z.array(z.string()),
      summary: z.string(),
    }),
  }),
  rules: z.array(
    z.object({
      ruleId: z.string().min(1),
      action: z.enum(["PAY_SELLER", "REFUND_BUYER", "HOLD_REVIEW"]),
      label: z.string().min(1),
      description: z.string().min(1),
      requiredSafetyProperties: z.array(z.string()),
      appliesToPolicies: z.array(PolicyIdSchema),
    })
  ),
});

export function resolveWorkspaceRoot(startDir = process.cwd()): string {
  let current = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(current, "config", "settlement-config.json");
    if (fs.existsSync(candidate)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(
    `Could not locate workspace root containing config/settlement-config.json from ${startDir}`
  );
}

export function loadSettlementConfig(workspaceRoot?: string): SettlementConfig {
  const root = workspaceRoot ?? resolveWorkspaceRoot();
  const filePath = path.join(root, "config", "settlement-config.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return SettlementConfigSchema.parse(raw);
}

export function loadAcceptedDecisionRules(
  workspaceRoot?: string
): AcceptedDecisionRulesArtifact {
  const root = workspaceRoot ?? resolveWorkspaceRoot();
  const filePath = path.join(root, "config", "accepted-decision-rules.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return AcceptedDecisionRulesSchema.parse(raw);
}
