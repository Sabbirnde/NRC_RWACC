import {
  evaluateDecisionWithRules,
  type AcceptedDecisionRulesArtifact,
  type GuardDecision,
  type VerifiedEvidence,
} from "@rwa/shared";
import { AuditEvidenceStore } from "../audit/AuditEvidenceStore.js";

/**
 * Figure 1 (Runtime Box 3): Settlement guard.
 * Applies design-time `Accepted decision rules` to `VerifiedEvidence` and routes execution into:
 *   - Pay seller (valid commit)
 *   - Refund buyer (final abort)
 *   - Hold / review (unresolved) -> logged to AuditEvidenceStore
 */
export class SettlementGuard {
  constructor(
    private readonly acceptedRules: AcceptedDecisionRulesArtifact,
    private readonly auditStore: AuditEvidenceStore
  ) {}

  evaluate(evidence: VerifiedEvidence): GuardDecision {
    const decision = evaluateDecisionWithRules(evidence, this.acceptedRules);
    if (decision.action === "HOLD_REVIEW") {
      this.auditStore.recordHoldReview(decision, evidence);
    }
    return decision;
  }
}
