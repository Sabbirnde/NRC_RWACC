import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AcceptedDecisionRulesArtifact,
  AuditEvidenceRecord,
  GuardDecision,
  OnChainReceipt,
  VerifiedEvidence,
} from "@rwa/shared";

export class AuditEvidenceStore {
  private records: AuditEvidenceRecord[] = [];
  private readonly persistPath?: string;

  constructor(persistPath?: string) {
    this.persistPath = persistPath;
    if (this.persistPath) {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, "", "utf8");
    }
  }

  private appendRecord(
    category: AuditEvidenceRecord["category"],
    tradeId: string,
    authorityEpoch: number,
    payload: unknown
  ): AuditEvidenceRecord {
    const seq = this.records.length + 1;
    const prevHash =
      this.records.length === 0
        ? "0x" + "0".repeat(64)
        : this.records[this.records.length - 1].hash;
    const timestampIso = new Date().toISOString();
    const recordId = `audit-${seq}-${category.toLowerCase()}`;
    const body = JSON.stringify({
      seq,
      recordId,
      category,
      tradeId,
      authorityEpoch,
      timestampIso,
      payload,
      prevHash,
    });
    const hash = "0x" + crypto.createHash("sha256").update(body).digest("hex");

    const record: AuditEvidenceRecord = {
      seq,
      recordId,
      category,
      tradeId,
      authorityEpoch,
      timestampIso,
      payload,
      prevHash,
      hash,
    };

    this.records.push(record);
    if (this.persistPath) {
      fs.appendFileSync(this.persistPath, JSON.stringify(record) + "\n", "utf8");
    }
    return record;
  }

  recordAcceptedRules(rules: AcceptedDecisionRulesArtifact): AuditEvidenceRecord {
    return this.appendRecord("ACCEPTED_DECISION_RULES", "GLOBAL", 0, {
      version: rules.version,
      recommendedPolicy: rules.recommendedPolicy,
      finalityRequirements: rules.finalityRequirements,
      ruleIds: rules.rules.map((r) => r.ruleId),
    });
  }

  recordVerifiedEvidence(evidence: VerifiedEvidence): AuditEvidenceRecord {
    return this.appendRecord(
      "VERIFIED_EVIDENCE",
      evidence.tradeId,
      evidence.latestAuthorityEpoch,
      evidence
    );
  }

  recordHoldReview(decision: GuardDecision, evidence: VerifiedEvidence): AuditEvidenceRecord {
    return this.appendRecord(
      "HOLD_REVIEW",
      decision.tradeId,
      decision.authorityEpoch,
      {
        decision,
        shareTransferCommitted: evidence.shareTransferCommitted,
        shareTransferFinalized: evidence.shareTransferFinalized,
        issuerDecision: evidence.issuerDecision,
        hasUnfinalizedActivity: evidence.hasUnfinalizedActivity,
      }
    );
  }

  recordOnChainReceipt(receipt: OnChainReceipt): AuditEvidenceRecord {
    return this.appendRecord(
      "ON_CHAIN_RECEIPT",
      receipt.tradeId,
      receipt.authorityEpoch,
      receipt
    );
  }

  recordReorgRollback(
    tradeId: string,
    authorityEpoch: number,
    details: Record<string, unknown>
  ): AuditEvidenceRecord {
    return this.appendRecord("REORG_ROLLBACK", tradeId, authorityEpoch, details);
  }

  recordRejection(
    tradeId: string,
    authorityEpoch: number,
    reason: string,
    eventId: string
  ): AuditEvidenceRecord {
    return this.appendRecord("VERIFICATION_REJECTION", tradeId, authorityEpoch, {
      eventId,
      reason,
    });
  }

  getAll(): AuditEvidenceRecord[] {
    return [...this.records];
  }

  getByTrade(tradeId: string): AuditEvidenceRecord[] {
    return this.records.filter(
      (r) => r.tradeId === tradeId || r.tradeId === "GLOBAL"
    );
  }

  verifyIntegrity(): { valid: boolean; totalRecords: number; brokenAtSeq?: number } {
    let expectedPrev = "0x" + "0".repeat(64);
    for (const rec of this.records) {
      if (rec.prevHash !== expectedPrev) {
        return {
          valid: false,
          totalRecords: this.records.length,
          brokenAtSeq: rec.seq,
        };
      }
      const body = JSON.stringify({
        seq: rec.seq,
        recordId: rec.recordId,
        category: rec.category,
        tradeId: rec.tradeId,
        authorityEpoch: rec.authorityEpoch,
        timestampIso: rec.timestampIso,
        payload: rec.payload,
        prevHash: rec.prevHash,
      });
      const recomputed =
        "0x" + crypto.createHash("sha256").update(body).digest("hex");
      if (recomputed !== rec.hash) {
        return {
          valid: false,
          totalRecords: this.records.length,
          brokenAtSeq: rec.seq,
        };
      }
      expectedPrev = rec.hash;
    }
    return { valid: true, totalRecords: this.records.length };
  }
}
