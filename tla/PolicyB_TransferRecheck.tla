-------------------------- MODULE PolicyB_TransferRecheck --------------------------
(*
  Policy B: Transfer-Time Eligibility Re-Check (Unversioned)
  Synchronized on the EXACT SAME adversarial harness as PolicyC_VersionedEpoch:
    - Two-phase Ethereum share commit: EthProposeCommitWithLiveRecheck (pending)
      followed by EthFinalizeCommit (finalized), creating an explicit unfinalized window.
    - Unfinalized Polygon PoS escrow funding window (FundEscrowUnfinalized -> FinalizeEscrowFunding).
    - Ethereum chain reorganizations (EthReorgRollback bounded by MaxReorgs = 1),
      leaving stale ETH_COMMIT_UNFINALIZED messages in the network bag.
    - Mid-flight buyer revocations across pre-commit, unfinalized window, and post-finality.
    - Temporary-hold resolution actions (IssuerResolveHoldToAbort, IssuerResolveHoldToCommit).
    - Adversarial duplicate/out-of-order message injection (DeliverAdversarialMessage).
  Policy B flaws demonstrated by TLC under this symmetric adversarial model:
    1. S2 (NoPayWithoutFinalValidCommit): EscrowPayWithLiveRecheck pays on unfinalized or
       reorg-dropped ETH_COMMIT_UNFINALIZED messages before EthFinalizeCommit completes.
    2. S3 (NoRefundAfterOwnershipTransfer): Unversioned live re-check triggers
       EscrowRefundOnLiveRevocation on delayed/post-commit/unfinalized revocations OR during
       temporary suspension before IssuerResolveHoldToCommit re-enables transfer on Ethereum.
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

\* Policy B checks live Ethereum buyerEligible (and non-abort) when proposing share transfer,
\* entering an unfinalized pending confirmation window. Because Ethereum cannot observe Polygon's
\* unversioned escrow state, temporary suspension overrides remain executable after premature refunds.
EthProposeCommitWithLiveRecheck ==
    /\ orderPlaced
    /\ escrowState /= "UNFUNDED"
    /\ buyerEligible
    /\ issuerDecision /= "ABORT_FINAL"
    /\ ~ethPending
    /\ ~ethFinalized
    /\ ethPending' = TRUE
    /\ commitEpoch' = authorityEpoch
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> authorityEpoch, dup |-> FALSE]}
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

\* Guard may log hold while awaiting events
GuardHoldReview ==
    /\ escrowState = "HELD"
    /\ ~holdReviewLogged
    /\ holdReviewLogged' = TRUE
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
                   msgs, verifiedCommitEpoch, verifiedAbortEpoch>>

\* Policy B flaw 1: Polygon escrow pays seller on unfinalized/reorged commit events without ethFinalized gating!
EscrowPayWithLiveRecheck ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ buyerEligible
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

\* Policy B flaw 2: re-checks live buyerEligible at Polygon escrow without verifying canonical Ethereum
\* non-commit/finality or finalized ABORT_FINAL! Fails S3 on post-commit, unfinalized-window, delayed,
\* and temporary-suspension revocations.
EscrowRefundOnLiveRevocation ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ ~buyerEligible
    /\ escrowState' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ msgs' = msgs \cup {[kind |-> "RECEIPT_REFUNDED", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
                   escrowFinalized, paidCount,
                   verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged>>

TerminalStutter ==
    /\ escrowState \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

\* Uncoordinated timeout fallback (without canonical L1 non-commit attestation & order cancel):
\* breaks eligible-buyer stall deadlock, but races with Ethereum transfer to violate S3.
EscrowTimeoutRefundUnderPolicyB ==
    /\ escrowState = "HELD"
    /\ escrowFinalized
    /\ ~ethFinalized
    /\ escrowState' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ msgs' = msgs \cup {[kind |-> "RECEIPT_REFUNDED", epoch |-> authorityEpoch, dup |-> FALSE]}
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
    \/ EthProposeCommitWithLiveRecheck
    \/ EthReorgRollback
    \/ EthFinalizeCommit
    \/ DeliverAdversarialMessage
    \/ GuardHoldReview
    \/ EscrowPayWithLiveRecheck
    \/ EscrowRefundOnLiveRevocation
    \/ TerminalStutter

NextWithTimeout ==
    \/ Next
    \/ EscrowTimeoutRefundUnderPolicyB

Spec == InitCommon /\ [][Next]_vars

(*
  RQ 5 Conditional Liveness for Policy B (Unversioned Live Re-Check):
  Assuming finite L1 reorgs (MaxReorgs), Polygon finality, seller/Ethereum commit
  execution, and Guard execution fairness, Policy B settles (at the cost of S2/S3).
*)
LivenessSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthProposeCommitWithLiveRecheck)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayWithLiveRecheck)
    /\ WF_vars(EscrowRefundOnLiveRevocation)

(*
  RQ 5 Unresponsive Seller / Stalled Commit Counterexample for Policy B:
  Removing WF(EthProposeCommitWithLiveRecheck) leaves eligible buyers locked in
  HELD indefinitely because EscrowRefundOnLiveRevocation requires ~buyerEligible.
*)
UnfairCommitSpec ==
    /\ Spec
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayWithLiveRecheck)
    /\ WF_vars(EscrowRefundOnLiveRevocation)

(*
  RQ 5 Uncoordinated Timeout Race for Policy B:
  Naive timeout refund settles stalled orders, but races with Ethereum transfer/override
  to violate S3_NoRefundAfterOwnershipTransfer when L1 cancellation is omitted.
*)
TimeoutRaceSpec ==
    /\ InitCommon
    /\ [][NextWithTimeout]_vars
    /\ WF_vars(FinalizeEscrowFunding)
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(EscrowPayWithLiveRecheck)
    /\ WF_vars(EscrowRefundOnLiveRevocation)
    /\ WF_vars(EscrowTimeoutRefundUnderPolicyB)

\* Targeted property isolating S2 leakage specifically after an L1 fork rollback (reorgsUsed > 0)
S2_ReorgRollbackLeakageInvariant ==
    ~(reorgsUsed > 0 /\ escrowState = "PAID" /\ ~ethFinalized /\ shareOwner = "SELLER")

\* Targeted property isolating S3 split-brain after a temporary suspension was overridden
S3_TempHoldOverrideInvariant ==
    ~(\E m \in msgs : m.kind = "COMMIT_AUTH_OVERRIDE" /\ shareOwner = "BUYER" /\ escrowState = "REFUNDED")

TimeoutRaceS3Invariant ==
    S3_NoRefundAfterOwnershipTransfer

=============================================================================
