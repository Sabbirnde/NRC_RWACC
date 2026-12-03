import fs from "node:fs";
import path from "node:path";
import { loadSettlementConfig, resolveWorkspaceRoot } from "./config.js";
import { buildAcceptedDecisionRulesArtifact } from "./rules.js";
import type { AcceptedDecisionRulesArtifact } from "./types.js";

function loadTlcSummaryIfPresent(
  workspaceRoot: string
): AcceptedDecisionRulesArtifact["tlcVerificationSummary"] | undefined {
  const reportPath = path.join(
    workspaceRoot,
    "artifacts",
    "tlc-reports",
    "summary.json"
  );
  if (!fs.existsSync(reportPath)) {
    return undefined;
  }
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  if (!report.policyA || !report.policyB || !report.policyC) {
    return undefined;
  }
  return {
    policyA: {
      safetyPassed: Boolean(report.policyA.passed),
      violatedProperties: report.policyA.violatedProperties ?? [],
      summary: report.policyA.summary ?? "",
    },
    policyB: {
      safetyPassed: Boolean(report.policyB.passed),
      violatedProperties: report.policyB.violatedProperties ?? [],
      summary: report.policyB.summary ?? "",
    },
    policyC: {
      safetyPassed: Boolean(report.policyC.safetyPassed),
      conditionalLivenessPassed: Boolean(report.policyC.livenessPassed),
      verifiedProperties: report.policyC.verifiedProperties ?? [],
      summary: report.policyC.summary ?? "",
    },
  };
}

function main() {
  const workspaceRoot = resolveWorkspaceRoot();
  const config = loadSettlementConfig(workspaceRoot);
  const tlcSummary = loadTlcSummaryIfPresent(workspaceRoot);
  const artifact = buildAcceptedDecisionRulesArtifact(config, tlcSummary);

  const outPath = path.join(
    workspaceRoot,
    "config",
    "accepted-decision-rules.json"
  );
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  console.log(`[export-rules] Wrote accepted decision rules to ${outPath}`);
}

main();
