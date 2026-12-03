-------------------------- MODULE PolicyA_OrderTime --------------------------
(*
  Policy A: Order-Time Eligibility Check
  Synchronized on the EXACT SAME adversarial harness as PolicyC_VersionedEpoch:
    - Two-phase Ethereum share commit: EthProposeCommitUnderOrderSnapshot (pending)
      followed by EthFinalizeCommit (finalized), creating an explicit unfinalized window.
    - Unfinalized Polygon PoS escrow funding window (FundEscrowUnfinalized -> FinalizeEscrowFunding).
    - Ethereum chain reorganizations (EthReorgRollback bounded by MaxReorgs = 1),
      leaving stale ETH_COMMIT_UNFINALIZED messages in the network bag.
    - Mid-flight buyer revocations across pre-commit, unfinalized window, and post-finality.
    - Temporary-hold resolution actions (IssuerResolveHoldToAbort, IssuerResolveHoldToCommit).
    - Adversarial duplicate/out-of-order message injection (DeliverAdversarialMessage).
  Policy A flaws demonstrated by TLC under this symmetric adversarial model:
    1. S2 (NoPayWithoutFinalValidCommit): EscrowPayUnderPolicyA pays on unfinalized or
       reorg-dropped ETH_COMMIT_UNFINALIZED messages before EthFinalizeCommit completes.
    2. S4 (IssuerAuthorizationCompliance): EthProposeCommitUnderOrderSnapshot relies solely on
       stale orderApproved = TRUE, ignoring pre-commit revocations, HOLD, and ABORT_FINAL.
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

\* Shared issuer revocation adversary across pre-commit, unfinalized window, and post-finality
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
            THEN /\ UNCHANGED preCommitRevoked
                 /\ issuerDecision' = "HOLD"
                 /\ decisionEpoch' = authorityEpoch + 1
                 /\ decisionFinalized' = FALSE
                 /\ msgs' = msgs \cup {[kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
            ELSE /\ UNCHANGED <<preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized>>
                 /\ msgs' = msgs \cup {[kind |-> "PROSPECTIVE_REVOKE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Shared issuer hold resolution: HOLD -> ABORT_FINAL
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

\* Shared issuer temporary-hold override: HOLD -> COMMIT_AUTH at incremented epoch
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

\* Policy A flaw 1: Ethereum transfer proposes into unfinalized block using ONLY stale orderApproved = TRUE
\* (ignores buyerEligible, ISSUER_HOLD, and ABORT_FINAL!).
EthProposeCommitUnderOrderSnapshot ==
    /\ orderPlaced
    /\ escrowState = "HELD"
    /\ orderApproved
    /\ ~ethPending
    /\ ~ethFinalized
    /\ ethPending' = TRUE
    /\ commitEpoch' = orderEpoch
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> orderEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethFinalized, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

\* Shared Ethereum L1 reorg rolls back unfinalized block; stale ETH_COMMIT_UNFINALIZED remains in msgs!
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

\* Shared Ethereum block finalization turns unfinalized pending commit into canonical shareOwner = "BUYER"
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

\* Shared adversarial network duplication / delayed replay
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

\* Guard may log hold while awaiting events (benign noop before settlement)
GuardHoldReview ==
    /\ escrowState = "HELD"
    /\ ~holdReviewLogged
    /\ holdReviewLogged' = TRUE
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   msgs, verifiedCommitEpoch, verifiedAbortEpoch>>

\* Policy A flaw 2: Polygon escrow pays seller on any observed commit message (even unfinalized/reorged)
\* whenever orderApproved = TRUE, violating S2 (and S4 after pre-commit revocations).
EscrowPayUnderPolicyA ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ orderApproved
    /\ \E m \in msgs :
        /\ m.kind \in {"ETH_COMMIT_UNFINALIZED", "ETH_COMMIT_FINAL"}
        /\ escrowState' = "PAID"
        /\ paidCount' = paidCount + 1
        /\ receiptIssued' = "PAID"
        /\ msgs' = msgs \cup {[kind |-> "RECEIPT_PAID", epoch |-> m.epoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowFinalized, refundCount,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

TerminalStutter ==
    /\ escrowState \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

\* Uncoordinated timeout fallback (if added to Policy A without Ethereum timeout cancellation):
\* restores buyer refund on stalled commits, but races with canonical L1 execution to breach S3.
EscrowTimeoutRefundUnderPolicyA ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ ~ethFinalized
    /\ escrowState' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ msgs' = msgs \cup {[kind |-> "RECEIPT_REFUNDED", epoch |-> orderEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowFinalized, paidCount,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

Next ==
    \/ PlaceOrder
    \/ FundEscrowUnfinalized
    \/ FinalizeEscrowFunding
    \/ RevokeBuyer
    \/ IssuerResolveHoldToAbort
    \/ IssuerResolveHoldToCommit
    \/ EthProposeCommitUnderOrderSnapshot
    \/ EthReorgRollback
    \/ EthFinalizeCommit
    \/ DeliverAdversarialMessage
    \/ GuardHoldReview
    \/ EscrowPayUnderPolicyA
    \/ TerminalStutter

NextWithTimeout ==
    \/ Next
    \/ EscrowTimeoutRefundUnderPolicyA

Spec == InitCommon /\ [][Next]_vars

(*
  RQ 5 Conditional Liveness for Policy A (Order-Time):
  Assuming finite L1 reorgs (MaxReorgs), Polygon finality, seller/Ethereum commit
  execution, and Guard relay fairness, Policy A reaches PAID (even ignoring holds,
  at the cost of violating S2/S4).
*)
LivenessSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthProposeCommitUnderOrderSnapshot)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayUnderPolicyA)

(*
  RQ 5 Unresponsive Seller / Stalled Commit Counterexample for Policy A:
  Removing WF(EthProposeCommitUnderOrderSnapshot) leaves funded HELD escrow
  permanently stuck because Policy A lacks an escrow timeout/refund fallback.
*)
UnfairCommitSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayUnderPolicyA)

(*
  RQ 5 Uncoordinated Timeout Race for Policy A:
  Adding naive Polygon timeout refund recovers L1 termination without seller commit
  fairness, but violates S3 when EthProposeCommitUnderOrderSnapshot still settles L1.
*)
TimeoutRaceSpec ==
    /\ InitCommon
    /\ [][NextWithTimeout]_vars
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayUnderPolicyA)
    /\ WF_vars(EscrowTimeoutRefundUnderPolicyA)

\* Targeted property isolating S2 leakage specifically after an L1 fork rollback (reorgsUsed > 0)
S2_ReorgRollbackLeakageInvariant ==
    ~(reorgsUsed > 0 /\ escrowState = "PAID" /\ ~ethFinalized /\ shareOwner = "SELLER")

\* Wait-free L1 commit before finalizing L1 transfer can violate S3 after uncoordinated refund
TimeoutRaceS3Invariant ==
    S3_NoRefundAfterOwnershipTransfer

=============================================================================
