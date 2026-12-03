------------------------ MODULE PolicyC_VersionedEpoch ------------------------
(*
  Policy C (Proposed Architecture):
  Versioned Authority-Epoch Decision Record + Finality-Aware Settlement Guard
  - Every order and issuer decision is bound to (tradeId, authorityEpoch).
  - Unfinalized Ethereum blocks do not release escrow funds and can reorg out.
  - Pre-commit revocations resolve through HOLD -> ABORT_FINAL -> REFUND_BUYER.
  - Post-commit revocations apply prospectively only and cannot trigger refund
    after canonical share ownership has transferred (satisfies S1-S5).
  - Under bounded finality, message delivery, and bounded issuer hold resolution,
    satisfies conditional liveness L1.
*)
EXTENDS SettlementCommon

PlaceOrder ==
    /\ ~orderPlaced
    /\ buyerEligible
    /\ orderPlaced' = TRUE
    /\ orderEpoch' = authorityEpoch
    /\ orderApproved' = TRUE
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ORDER_AUTH", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<buyerEligible, authorityEpoch, preCommitRevoked,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount,
                   receiptIssued, verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

FundEscrowUnfinalized ==
    /\ orderPlaced
    /\ escrowState = "UNFUNDED"
    /\ escrowState' = "HELD"
    /\ escrowFinalized' = FALSE
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   paidCount, refundCount, receiptIssued, msgs,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

FinalizeEscrowFunding ==
    /\ escrowState = "HELD"
    /\ ~escrowFinalized
    /\ escrowFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ESCROW_FUNDED_FINAL", epoch |-> orderEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Issuer revokes buyer eligibility; records HOLD (when pending/pre-commit) at new monotonic epoch
RevokeBuyer ==
    /\ orderPlaced
    /\ buyerEligible
    /\ authorityEpoch < MaxEpoch
    /\ buyerEligible' = FALSE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ IF ~ethPending /\ ~ethFinalized
       THEN /\ preCommitRevoked' = TRUE
            /\ issuerDecision' = "HOLD"
            /\ decisionEpoch' = authorityEpoch + 1
            /\ decisionFinalized' = FALSE
            /\ msgs' = msgs \cup {[kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
       ELSE IF ethPending /\ ~ethFinalized
            THEN \* Revocation occurred while Ethereum transfer is unfinalized: hold until finality/reorg resolves
                 /\ UNCHANGED preCommitRevoked
                 /\ issuerDecision' = "HOLD"
                 /\ decisionEpoch' = authorityEpoch + 1
                 /\ decisionFinalized' = FALSE
                 /\ msgs' = msgs \cup {[kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
            ELSE \* Post-commit revocation: prospective only; canonical commit remains valid
                 /\ UNCHANGED <<preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized>>
                 /\ msgs' = msgs \cup {[kind |-> "PROSPECTIVE_REVOKE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Bounded issuer resolution of HOLD -> ABORT_FINAL (when no canonical commit exists)
IssuerResolveHoldToAbort ==
    /\ orderPlaced
    /\ ~ethPending
    /\ ~ethFinalized
    /\ ~buyerEligible
    /\ issuerDecision \in {"HOLD", "COMMIT_AUTH"}
    /\ ~(issuerDecision = "ABORT_FINAL" /\ decisionFinalized)
    /\ authorityEpoch <= MaxEpoch
    /\ preCommitRevoked' = TRUE
    /\ issuerDecision' = "ABORT_FINAL"
    /\ decisionEpoch' = authorityEpoch
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ABORT_FINAL", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Optional issuer resolution of HOLD -> COMMIT_AUTH override (re-authorizing buyer at higher epoch)
IssuerResolveHoldToCommit ==
    /\ orderPlaced
    /\ ~ethPending
    /\ ~ethFinalized
    /\ issuerDecision = "HOLD"
    /\ authorityEpoch < MaxEpoch
    /\ buyerEligible' = TRUE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch + 1
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "COMMIT_AUTH_OVERRIDE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, preCommitRevoked,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Ethereum proposes share transfer in unfinalized block while buyer is eligible and authorized
EthProposeCommit ==
    /\ orderPlaced
    /\ escrowState = "HELD"
    /\ ~ethPending
    /\ ~ethFinalized
    /\ buyerEligible
    /\ issuerDecision = "COMMIT_AUTH"
    /\ decisionFinalized
    /\ ethPending' = TRUE
    /\ commitEpoch' = decisionEpoch
    \* Eager unfinalized event enters message network (may be stale if reorged!)
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> decisionEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethFinalized, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Ethereum reorg drops unfinalized block (stale unfinalized message remains in msgs!)
EthReorgRollback ==
    /\ ethPending
    /\ ~ethFinalized
    /\ reorgsUsed < MaxReorgs
    /\ ethPending' = FALSE
    /\ commitEpoch' = 0
    /\ reorgsUsed' = reorgsUsed + 1
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethFinalized, shareOwner, escrowState, escrowFinalized,
                   paidCount, refundCount, receiptIssued, msgs,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Ethereum finalizes canonical block containing the share transfer
EthFinalizeCommit ==
    /\ ethPending
    /\ ~ethFinalized
    /\ ethPending' = FALSE
    /\ ethFinalized' = TRUE
    /\ shareOwner' = "BUYER"
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_FINAL", epoch |-> commitEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   commitEpoch, reorgsUsed, escrowState, escrowFinalized,
                   paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Adversarial network delivery: duplicate or stale out-of-order messages injected into msgs
DeliverAdversarialMessage ==
    /\ orderPlaced
    /\ \E m \in msgs :
        /\ ~m.dup
        /\ msgs' = msgs \cup {[kind |-> m.kind, epoch |-> m.epoch, dup |-> TRUE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Finality-Aware Monitor + Evidence Verifier: accepts ONLY finalized canonical commit proof
VerifyFinalCommit ==
    /\ verifiedCommitEpoch = 0
    /\ \E m \in msgs :
        /\ m.kind = "ETH_COMMIT_FINAL"
        /\ ethFinalized
        /\ m.epoch = commitEpoch
        /\ m.epoch >= orderEpoch
        /\ verifiedCommitEpoch' = m.epoch
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   msgs, verifiedAbortEpoch, holdReviewLogged>>

\* Finality-Aware Monitor + Evidence Verifier: accepts ONLY finalized abort proof when no share commit exists
VerifyFinalAbort ==
    /\ verifiedAbortEpoch = 0
    /\ ~ethPending
    /\ ~ethFinalized
    /\ shareOwner = "SELLER"
    /\ \E m \in msgs :
        /\ m.kind = "ABORT_FINAL"
        /\ decisionFinalized
        /\ m.epoch = decisionEpoch
        /\ m.epoch >= orderEpoch
        /\ verifiedAbortEpoch' = m.epoch
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   msgs, verifiedCommitEpoch, holdReviewLogged>>

\* Settlement Guard: Hold / review (unresolved)
GuardHoldReview ==
    /\ escrowState = "HELD"
    /\ verifiedCommitEpoch = 0
    /\ verifiedAbortEpoch = 0
    /\ ~holdReviewLogged
    /\ holdReviewLogged' = TRUE
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   msgs, verifiedCommitEpoch, verifiedAbortEpoch>>

\* Settlement Guard -> Pay seller (valid commit) -> Escrow execution -> On-chain receipt PAID
GuardPaySeller ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ verifiedCommitEpoch >= orderEpoch
    /\ verifiedCommitEpoch > 0
    /\ verifiedAbortEpoch = 0
    /\ receiptIssued = "NONE"
    /\ escrowState' = "PAID"
    /\ paidCount' = paidCount + 1
    /\ receiptIssued' = "PAID"
    /\ msgs' = msgs \cup {[kind |-> "RECEIPT_PAID", epoch |-> verifiedCommitEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowFinalized, refundCount, verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Settlement Guard -> Refund buyer (final abort) -> Escrow execution -> On-chain receipt REFUNDED
GuardRefundBuyer ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ verifiedAbortEpoch >= orderEpoch
    /\ verifiedAbortEpoch > 0
    /\ verifiedCommitEpoch = 0
    /\ ~ethPending
    /\ ~ethFinalized
    /\ shareOwner = "SELLER"
    /\ receiptIssued = "NONE"
    /\ escrowState' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ msgs' = msgs \cup {[kind |-> "RECEIPT_REFUNDED", epoch |-> verifiedAbortEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowFinalized, paidCount, verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Terminal stuttering allowed once escrow settled
TerminalStutter ==
    /\ escrowState \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

Next ==
    \/ PlaceOrder
    \/ FundEscrowUnfinalized
    \/ FinalizeEscrowFunding
    \/ RevokeBuyer
    \/ IssuerResolveHoldToAbort
    \/ IssuerResolveHoldToCommit
    \/ EthProposeCommit
    \/ EthReorgRollback
    \/ EthFinalizeCommit
    \/ DeliverAdversarialMessage
    \/ VerifyFinalCommit
    \/ VerifyFinalAbort
    \/ GuardHoldReview
    \/ GuardPaySeller
    \/ GuardRefundBuyer
    \/ TerminalStutter

Spec == InitCommon /\ [][Next]_vars

(*
  Conditional Liveness Specification (RQ 5):
  Requires fairness on chain finality, bounded issuer resolution of holds,
  evidence verification, and guard execution (with MaxReorgs bounding reorgs).
*)
LivenessSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthProposeCommit)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(IssuerResolveHoldToAbort)
    /\ WF_vars(VerifyFinalCommit)
    /\ WF_vars(VerifyFinalAbort)
    /\ WF_vars(GuardPaySeller)
    /\ WF_vars(GuardRefundBuyer)

(*
  Unfair Liveness Specification:
  Demonstrates why unconditional liveness fails if issuer never resolves HOLD
  (proof obligation for RQ 5: bounded issuer resolution required).
*)
UnboundedHoldSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthProposeCommit)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(VerifyFinalCommit)
    /\ WF_vars(VerifyFinalAbort)
    /\ WF_vars(GuardPaySeller)
    /\ WF_vars(GuardRefundBuyer)

=============================================================================
