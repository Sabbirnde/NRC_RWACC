------------------------- MODULE PolicyC_SymmetricActors -------------------------
(*
  Symmetric Actor Compliance Model for Policy C (Closing RQ1 Gap #4):
  Extends Policy C beyond `buyerEligible` revocation alone to symmetric
  `buyerEligible` AND `sellerEligible` (seller freeze / sanction) controls:
    1. Order placement (`PlaceOrder`) requires BOTH `buyerEligible /\ sellerEligible`.
    2. Pre-commit or unfinalized-window `FreezeSeller` produces the exact
       symmetric `HOLD` transition (`issuerDecision = "HOLD"`, `authorityEpoch + 1`)
       and blocks `EthProposeCommit` just like `RevokeBuyer`.
    3. Concurrent & interleaved compliance changes (`RevokeBuyer`, `FreezeSeller`,
       `RestoreBuyer`, `UnfreezeSeller`) enforce conjunctive clearance:
       partial restoration (`buyerEligible /\ ~sellerEligible` or vice versa)
       cannot lift `HOLD` or authorize share transfer until BOTH actors are compliant
       and re-authorized at `epoch >= minClearanceEpoch > orderEpoch`.
    4. Post-commit non-retroactivity (`S3`):
       - Post-finality `RevokeBuyer`: prospective only; innocent seller still receives `PAID`.
       - Post-finality `FreezeSeller`: puts automated `GuardPaySeller` into symmetric
         compliance quarantine (`HOLD`), NEVER refunds the buyer (`~S3`), and completes
         via unfreeze OR custodian escalated DVP recovery (`CustodianRecoverPaid`),
         preserving both S3 and unconditional L1 termination.
    5. Naive live-recheck contrast (`AllowNaiveSellerRefund = TRUE`):
       reproduces the symmetric Policy B S3 counterexample where a post-commit seller
       freeze triggers buyer USDC refund while buyer retains canonical Ethereum shares.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxEpoch,               \* e.g. 5 (supports order -> buyer revoke -> seller freeze -> partial restore -> dual override)
    MaxReorgs,              \* e.g. 1
    MaxDups,                \* e.g. 1
    AllowNaiveSellerRefund  \* FALSE for Policy C; TRUE to demonstrate naive Policy B S3 counterexample

VARIABLES
    authorityEpoch,         \* 1..MaxEpoch
    buyerEligible,          \* BOOLEAN
    sellerEligible,         \* BOOLEAN (FALSE = seller frozen / sanctioned)
    revokedActorAtPreCommit,\* {"NONE", "BUYER", "SELLER", "BOTH"}
    preCommitClearanceEpoch,\* 0..MaxEpoch: highest revocation/freeze epoch while no canonical commit stands
    orderPlaced,            \* BOOLEAN
    orderEpoch,             \* 0..MaxEpoch
    orderCancelledEth,      \* BOOLEAN
    issuerDecision,         \* {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}
    decisionEpoch,          \* 0..MaxEpoch
    decisionFinalized,      \* BOOLEAN
    ethStage,               \* {"NONE", "PENDING", "FINAL"}
    commitEpoch,            \* 0..MaxEpoch
    escrowStage,            \* {"UNFUNDED", "HELD_UNFINAL", "HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}
    issuerSilent,           \* BOOLEAN
    verifiedKind,           \* {"NONE", "COMMIT", "ABORT", "TIMEOUT_CANCEL"}
    verifiedEpoch,          \* 0..MaxEpoch
    paidCount,              \* 0..2
    refundCount,            \* 0..2
    receiptIssued,          \* {"NONE", "PAID", "REFUNDED"}
    reorgsUsed,             \* 0..MaxReorgs
    dupsUsed,               \* 0..MaxDups
    msgs                    \* Subset of messages [kind, epoch, dup]

vars == <<
    authorityEpoch, buyerEligible, sellerEligible,
    revokedActorAtPreCommit, preCommitClearanceEpoch,
    orderPlaced, orderEpoch, orderCancelledEth,
    issuerDecision, decisionEpoch, decisionFinalized,
    ethStage, commitEpoch, escrowStage, issuerSilent,
    verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
    reorgsUsed, dupsUsed, msgs
>>

ShareOwner == IF ethStage = "FINAL" THEN "BUYER" ELSE "SELLER"
EscrowFinalized == escrowStage \in {"HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}

MsgRecordSet ==
    [kind: {"ORDER_AUTH", "BUYER_REVOKE", "SELLER_FREEZE", "BUYER_RESTORE", "SELLER_UNFREEZE",
            "ISSUER_HOLD", "COMMIT_OVERRIDE", "ABORT_FINAL", "ETH_COMMIT_FINAL",
            "ETH_CANCEL_FINAL", "PROSPECTIVE_BUYER_REVOKE", "PROSPECTIVE_SELLER_FREEZE"},
     epoch: 1..MaxEpoch,
     dup: BOOLEAN]

TypeOK ==
    /\ authorityEpoch \in 1..MaxEpoch
    /\ buyerEligible \in BOOLEAN
    /\ sellerEligible \in BOOLEAN
    /\ revokedActorAtPreCommit \in {"NONE", "BUYER", "SELLER", "BOTH"}
    /\ preCommitClearanceEpoch \in 0..MaxEpoch
    /\ orderPlaced \in BOOLEAN
    /\ orderEpoch \in 0..MaxEpoch
    /\ orderCancelledEth \in BOOLEAN
    /\ issuerDecision \in {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}
    /\ decisionEpoch \in 0..MaxEpoch
    /\ decisionFinalized \in BOOLEAN
    /\ ethStage \in {"NONE", "PENDING", "FINAL"}
    /\ commitEpoch \in 0..MaxEpoch
    /\ escrowStage \in {"UNFUNDED", "HELD_UNFINAL", "HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}
    /\ issuerSilent \in BOOLEAN
    /\ verifiedKind \in {"NONE", "COMMIT", "ABORT", "TIMEOUT_CANCEL"}
    /\ verifiedEpoch \in 0..MaxEpoch
    /\ paidCount \in 0..2
    /\ refundCount \in 0..2
    /\ receiptIssued \in {"NONE", "PAID", "REFUNDED"}
    /\ reorgsUsed \in 0..MaxReorgs
    /\ dupsUsed \in 0..MaxDups
    /\ msgs \subseteq MsgRecordSet

Init ==
    /\ authorityEpoch = 1
    /\ buyerEligible = TRUE
    /\ sellerEligible = TRUE
    /\ revokedActorAtPreCommit = "NONE"
    /\ preCommitClearanceEpoch = 0
    /\ orderPlaced = FALSE
    /\ orderEpoch = 0
    /\ orderCancelledEth = FALSE
    /\ issuerDecision = "NONE"
    /\ decisionEpoch = 0
    /\ decisionFinalized = FALSE
    /\ ethStage = "NONE"
    /\ commitEpoch = 0
    /\ escrowStage = "UNFUNDED"
    /\ issuerSilent = FALSE
    /\ verifiedKind = "NONE"
    /\ verifiedEpoch = 0
    /\ paidCount = 0
    /\ refundCount = 0
    /\ receiptIssued = "NONE"
    /\ reorgsUsed = 0
    /\ dupsUsed = 0
    /\ msgs = {}

PlaceOrder ==
    /\ ~orderPlaced
    /\ buyerEligible
    /\ sellerEligible
    /\ orderPlaced' = TRUE
    /\ orderEpoch' = authorityEpoch
    /\ preCommitClearanceEpoch' = authorityEpoch
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ORDER_AUTH", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   orderCancelledEth, ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed>>

FundEscrowUnfinalized ==
    /\ orderPlaced
    /\ escrowStage = "UNFUNDED"
    /\ escrowStage' = "HELD_UNFINAL"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   issuerSilent, verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed, msgs>>

FinalizeEscrowFunding ==
    /\ escrowStage = "HELD_UNFINAL"
    /\ escrowStage' = "HELD_FINAL"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   issuerSilent, verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed, msgs>>

PolReorgFunding ==
    /\ escrowStage = "HELD_UNFINAL"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ escrowStage' = "UNFUNDED"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   issuerSilent, verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, dupsUsed, msgs>>

\* Buyer KYC/sanction revocation at any stage
RevokeBuyer ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ buyerEligible
    /\ authorityEpoch < MaxEpoch
    /\ buyerEligible' = FALSE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ IF ethStage = "NONE" /\ issuerDecision /= "ABORT_FINAL"
       THEN /\ revokedActorAtPreCommit' =
                IF revokedActorAtPreCommit \in {"SELLER", "BOTH"} THEN "BOTH" ELSE "BUYER"
            /\ preCommitClearanceEpoch' = authorityEpoch + 1
            /\ issuerDecision' = "HOLD"
            /\ decisionEpoch' = authorityEpoch + 1
            /\ decisionFinalized' = FALSE
            /\ msgs' = msgs \cup {[kind |-> "BUYER_REVOKE", epoch |-> authorityEpoch + 1, dup |-> FALSE],
                                  [kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
       ELSE IF ethStage = "PENDING" /\ issuerDecision /= "ABORT_FINAL"
            THEN /\ UNCHANGED <<revokedActorAtPreCommit, preCommitClearanceEpoch>>
                 /\ issuerDecision' = "HOLD"
                 /\ decisionEpoch' = authorityEpoch + 1
                 /\ decisionFinalized' = FALSE
                 /\ msgs' = msgs \cup {[kind |-> "BUYER_REVOKE", epoch |-> authorityEpoch + 1, dup |-> FALSE],
                                       [kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
            ELSE /\ UNCHANGED <<revokedActorAtPreCommit, preCommitClearanceEpoch,
                                issuerDecision, decisionEpoch, decisionFinalized>>
                 /\ msgs' = msgs \cup {[kind |-> "PROSPECTIVE_BUYER_REVOKE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<sellerEligible, orderPlaced, orderEpoch, orderCancelledEth,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

\* SYMMETRIC ADVERSARIAL EVENT: Seller freeze / sanction at any stage!
FreezeSeller ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ sellerEligible
    /\ authorityEpoch < MaxEpoch
    /\ sellerEligible' = FALSE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ IF ethStage = "NONE" /\ issuerDecision /= "ABORT_FINAL"
       THEN /\ revokedActorAtPreCommit' =
                IF revokedActorAtPreCommit \in {"BUYER", "BOTH"} THEN "BOTH" ELSE "SELLER"
            /\ preCommitClearanceEpoch' = authorityEpoch + 1
            /\ issuerDecision' = "HOLD"
            /\ decisionEpoch' = authorityEpoch + 1
            /\ decisionFinalized' = FALSE
            /\ msgs' = msgs \cup {[kind |-> "SELLER_FREEZE", epoch |-> authorityEpoch + 1, dup |-> FALSE],
                                  [kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
       ELSE IF ethStage = "PENDING" /\ issuerDecision /= "ABORT_FINAL"
            THEN /\ UNCHANGED <<revokedActorAtPreCommit, preCommitClearanceEpoch>>
                 /\ issuerDecision' = "HOLD"
                 /\ decisionEpoch' = authorityEpoch + 1
                 /\ decisionFinalized' = FALSE
                 /\ msgs' = msgs \cup {[kind |-> "SELLER_FREEZE", epoch |-> authorityEpoch + 1, dup |-> FALSE],
                                       [kind |-> "ISSUER_HOLD", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
            ELSE /\ UNCHANGED <<revokedActorAtPreCommit, preCommitClearanceEpoch,
                                issuerDecision, decisionEpoch, decisionFinalized>>
                 /\ msgs' = msgs \cup {[kind |-> "PROSPECTIVE_SELLER_FREEZE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<buyerEligible, orderPlaced, orderEpoch, orderCancelledEth,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

\* Partial restoration of buyer eligibility (does NOT clear HOLD on its own if seller remains frozen)
RestoreBuyer ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ ~buyerEligible
    /\ authorityEpoch < MaxEpoch
    /\ buyerEligible' = TRUE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ msgs' = msgs \cup {[kind |-> "BUYER_RESTORE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<sellerEligible, revokedActorAtPreCommit, preCommitClearanceEpoch,
                   orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

\* Partial unfreeze of seller eligibility (does NOT clear HOLD on its own if buyer remains ineligible)
UnfreezeSeller ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ ~sellerEligible
    /\ authorityEpoch < MaxEpoch
    /\ sellerEligible' = TRUE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ msgs' = msgs \cup {[kind |-> "SELLER_UNFREEZE", epoch |-> authorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<buyerEligible, revokedActorAtPreCommit, preCommitClearanceEpoch,
                   orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

IssuerBecomesSilent ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ issuerDecision = "HOLD"
    /\ issuerSilent' = TRUE
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

\* Issuer resolves HOLD -> ABORT_FINAL when no canonical transfer exists (symmetric for buyer or seller block)
IssuerResolveHoldToAbort ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ ~orderCancelledEth
    /\ ethStage = "NONE"
    /\ (~buyerEligible \/ ~sellerEligible \/ issuerDecision = "HOLD")
    /\ ~(issuerDecision = "ABORT_FINAL" /\ decisionFinalized)
    /\ authorityEpoch <= MaxEpoch
    /\ IF revokedActorAtPreCommit = "NONE"
       THEN revokedActorAtPreCommit' =
            IF ~buyerEligible /\ ~sellerEligible THEN "BOTH"
            ELSE IF ~buyerEligible THEN "BUYER"
            ELSE IF ~sellerEligible THEN "SELLER"
            ELSE "NONE"
       ELSE UNCHANGED revokedActorAtPreCommit
    /\ issuerDecision' = "ABORT_FINAL"
    /\ decisionEpoch' = authorityEpoch
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ABORT_FINAL", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, preCommitClearanceEpoch,
                   orderPlaced, orderEpoch, orderCancelledEth, ethStage, commitEpoch,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed>>

\* Issuer clears HOLD -> COMMIT_AUTH ONLY when BOTH buyer and seller satisfy compliance at >= preCommitClearanceEpoch
IssuerResolveHoldToCommit ==
    /\ orderPlaced
    /\ ~issuerSilent
    /\ ~orderCancelledEth
    /\ ethStage = "NONE"
    /\ buyerEligible
    /\ sellerEligible
    /\ issuerDecision = "HOLD"
    /\ authorityEpoch >= preCommitClearanceEpoch
    /\ authorityEpoch <= MaxEpoch
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch
    /\ decisionFinalized' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "COMMIT_OVERRIDE", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

\* Ethereum share transfer execution: blocked unless BOTH buyerEligible and sellerEligible hold,
\* order is not cancelled or escalated, and decision is COMMIT_AUTH at >= preCommitClearanceEpoch
EthProposeCommit ==
    /\ orderPlaced
    /\ ~orderCancelledEth
    /\ escrowStage \notin {"ESCALATED", "REFUNDED"}
    /\ ethStage = "NONE"
    /\ buyerEligible
    /\ sellerEligible
    /\ issuerDecision = "COMMIT_AUTH"
    /\ decisionFinalized
    /\ decisionEpoch >= orderEpoch
    /\ decisionEpoch >= preCommitClearanceEpoch
    /\ ethStage' = "PENDING"
    /\ commitEpoch' = decisionEpoch
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

EthReorgCommit ==
    /\ ethStage = "PENDING"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ ethStage' = "NONE"
    /\ commitEpoch' = 0
    /\ IF (~buyerEligible \/ ~sellerEligible \/ issuerDecision = "HOLD")
       THEN /\ preCommitClearanceEpoch' = IF authorityEpoch > preCommitClearanceEpoch THEN authorityEpoch ELSE preCommitClearanceEpoch
            /\ IF revokedActorAtPreCommit = "NONE"
               THEN revokedActorAtPreCommit' =
                    IF ~buyerEligible /\ ~sellerEligible THEN "BOTH"
                    ELSE IF ~buyerEligible THEN "BUYER"
                    ELSE IF ~sellerEligible THEN "SELLER"
                    ELSE "NONE"
               ELSE UNCHANGED revokedActorAtPreCommit
       ELSE UNCHANGED <<preCommitClearanceEpoch, revokedActorAtPreCommit>>
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible,
                   orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, dupsUsed, msgs>>

EthFinalizeCommit ==
    /\ ethStage = "PENDING"
    /\ ethStage' = "FINAL"
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_FINAL", epoch |-> commitEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

DeliverDuplicateMessage ==
    /\ dupsUsed < MaxDups
    /\ \E m \in msgs :
        /\ ~m.dup
        /\ dupsUsed' = dupsUsed + 1
        /\ msgs' = msgs \cup {[kind |-> m.kind, epoch |-> m.epoch, dup |-> TRUE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed>>

VerifyFinalCommit ==
    /\ verifiedKind = "NONE"
    /\ ethStage = "FINAL"
    /\ \E m \in msgs :
        /\ m.kind = "ETH_COMMIT_FINAL"
        /\ m.epoch = commitEpoch
        /\ m.epoch >= orderEpoch
        /\ (m.epoch >= preCommitClearanceEpoch \/ revokedActorAtPreCommit = "NONE")
        /\ verifiedKind' = "COMMIT"
        /\ verifiedEpoch' = m.epoch
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

VerifyFinalAbort ==
    /\ verifiedKind = "NONE"
    /\ ethStage = "NONE"
    /\ issuerDecision = "ABORT_FINAL"
    /\ decisionFinalized
    /\ \E m \in msgs :
        /\ m.kind = "ABORT_FINAL"
        /\ m.epoch = decisionEpoch
        /\ m.epoch >= orderEpoch
        /\ verifiedKind' = "ABORT"
        /\ verifiedEpoch' = m.epoch
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

\* Guard automated payout:
\*  - Requires finalized Ethereum commit (`verifiedKind = "COMMIT"`, `ethStage = "FINAL"`)
\*  - Prospective post-commit BUYER revocation does NOT block paying innocent seller
\*  - Post-commit SELLER freeze holds automated payout in compliance quarantine (`sellerEligible` guard),
\*    never issuing a refund (`S3`), until seller is unfrozen or custodian arbitration completes!
GuardPaySeller ==
    /\ escrowStage = "HELD_FINAL"
    /\ ethStage = "FINAL"
    /\ sellerEligible
    /\ verifiedKind = "COMMIT"
    /\ verifiedEpoch >= orderEpoch
    /\ issuerDecision /= "ABORT_FINAL"
    /\ paidCount = 0 /\ refundCount = 0
    /\ receiptIssued = "NONE"
    /\ escrowStage' = "PAID"
    /\ paidCount' = paidCount + 1
    /\ receiptIssued' = "PAID"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   refundCount, reorgsUsed, dupsUsed, msgs>>

GuardRefundBuyer ==
    /\ escrowStage = "HELD_FINAL"
    /\ ethStage = "NONE"
    /\ verifiedKind \in {"ABORT", "TIMEOUT_CANCEL"}
    /\ verifiedEpoch >= orderEpoch
    /\ paidCount = 0 /\ refundCount = 0
    /\ receiptIssued = "NONE"
    /\ escrowStage' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, reorgsUsed, dupsUsed, msgs>>

\* Naive Baseline Contrast (Policy B unversioned live-recheck when AllowNaiveSellerRefund = TRUE):
\* Refund buyer upon seller freeze EVEN AFTER canonical share commit on Ethereum (violates S3!)
NaivePolicyBSellerRefund ==
    /\ AllowNaiveSellerRefund
    /\ escrowStage = "HELD_FINAL"
    /\ ethStage = "FINAL"
    /\ ~sellerEligible
    /\ paidCount = 0 /\ refundCount = 0
    /\ receiptIssued = "NONE"
    /\ escrowStage' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, reorgsUsed, dupsUsed, msgs>>

\* Escalation & Custodian Arbitration Recovery (RQ5 bounded hold resolution for silent issuer, freeze, or seller stall)
EscalateHoldTimeout ==
    /\ escrowStage = "HELD_FINAL"
    /\ (issuerSilent \/ ~sellerEligible \/ ~buyerEligible \/ issuerDecision = "HOLD" \/ ethStage = "NONE")
    /\ escrowStage' = "ESCALATED"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

EthCancelEscalatedOrder ==
    /\ escrowStage = "ESCALATED"
    /\ ethStage = "NONE"
    /\ ~orderCancelledEth
    /\ orderCancelledEth' = TRUE
    /\ msgs' = msgs \cup {[kind |-> "ETH_CANCEL_FINAL", epoch |-> authorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount,
                   receiptIssued, reorgsUsed, dupsUsed>>

VerifyTimeoutCancel ==
    /\ verifiedKind = "NONE"
    /\ orderCancelledEth
    /\ ethStage = "NONE"
    /\ \E m \in msgs :
        /\ m.kind = "ETH_CANCEL_FINAL"
        /\ m.epoch >= orderEpoch
        /\ verifiedKind' = "TIMEOUT_CANCEL"
        /\ verifiedEpoch' = m.epoch
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, msgs>>

\* Resolves escalated finalized DVP (including permanently sanctioned post-commit seller quarantine) via compliance custody PAID
CustodianRecoverPaid ==
    /\ escrowStage = "ESCALATED"
    /\ ethStage = "FINAL"
    /\ verifiedKind = "COMMIT"
    /\ verifiedEpoch >= orderEpoch
    /\ receiptIssued = "NONE"
    /\ escrowStage' = "PAID"
    /\ paidCount' = paidCount + 1
    /\ receiptIssued' = "PAID"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   refundCount, reorgsUsed, dupsUsed, msgs>>

CustodianRecoverRefund ==
    /\ escrowStage = "ESCALATED"
    /\ ethStage = "NONE"
    /\ verifiedKind \in {"ABORT", "TIMEOUT_CANCEL"}
    /\ verifiedEpoch >= orderEpoch
    /\ receiptIssued = "NONE"
    /\ escrowStage' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ receiptIssued' = "REFUNDED"
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerEligible, revokedActorAtPreCommit,
                   preCommitClearanceEpoch, orderPlaced, orderEpoch, orderCancelledEth,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, reorgsUsed, dupsUsed, msgs>>

TerminalStutter ==
    /\ escrowStage \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

Next ==
    \/ TerminalStutter
    \/ PlaceOrder
    \/ FundEscrowUnfinalized
    \/ FinalizeEscrowFunding
    \/ PolReorgFunding
    \/ RevokeBuyer
    \/ FreezeSeller
    \/ RestoreBuyer
    \/ UnfreezeSeller
    \/ IssuerBecomesSilent
    \/ IssuerResolveHoldToAbort
    \/ IssuerResolveHoldToCommit
    \/ EthProposeCommit
    \/ EthReorgCommit
    \/ EthFinalizeCommit
    \/ DeliverDuplicateMessage
    \/ VerifyFinalCommit
    \/ VerifyFinalAbort
    \/ GuardPaySeller
    \/ GuardRefundBuyer
    \/ NaivePolicyBSellerRefund
    \/ EscalateHoldTimeout
    \/ EthCancelEscalatedOrder
    \/ VerifyTimeoutCancel
    \/ CustodianRecoverPaid
    \/ CustodianRecoverRefund

Spec == Init /\ [][Next]_vars

\* Symmetric Safety Invariant (S1-S5 + Symmetric Buyer/Seller Compliance Controls)
SafetyInvariantSymmetric ==
    /\ TypeOK
    \* S1: Idempotent single terminal outcome
    /\ paidCount <= 1 /\ refundCount <= 1 /\ (paidCount + refundCount) <= 1
    \* S2: Settled PAID implies canonical finalized Ethereum share transfer
    /\ (escrowStage = "PAID") =>
        (ethStage = "FINAL" /\ ShareOwner = "BUYER" /\ verifiedKind = "COMMIT")
    \* S3: Symmetric Post-Commit Non-Retroactivity (neither buyer revocation nor seller freeze triggers refund after BUYER owns shares)
    /\ (ShareOwner = "BUYER" \/ ethStage = "FINAL") =>
        (escrowStage /= "REFUNDED" /\ ~orderCancelledEth)
    \* S4_Symmetric: ANY pre-commit compliance hold (BUYER, SELLER, or BOTH) blocks commit at orderEpoch and requires >= preCommitClearanceEpoch > orderEpoch
    /\ (revokedActorAtPreCommit /= "NONE" /\ ethStage /= "NONE") =>
        (commitEpoch >= preCommitClearanceEpoch /\ commitEpoch > orderEpoch /\ issuerDecision /= "ABORT_FINAL")
    /\ (escrowStage = "PAID" /\ revokedActorAtPreCommit /= "NONE") =>
        (commitEpoch >= preCommitClearanceEpoch /\ commitEpoch > orderEpoch /\ verifiedEpoch > orderEpoch /\ issuerDecision /= "ABORT_FINAL")
    \* S4_ConjunctiveGate: Automated voluntary GuardPaySeller never releases USDC directly to a currently frozen seller without escalation
    /\ (paidCount = 1 /\ ~sellerEligible) =>
        (ethStage = "FINAL" /\ verifiedKind = "COMMIT")
    \* S5: Settled states preserve Polygon finality & matching on-chain receipt
    /\ (escrowStage = "PAID") => (EscrowFinalized /\ receiptIssued = "PAID")
    /\ (escrowStage = "REFUNDED") => (EscrowFinalized /\ receiptIssued = "REFUNDED" /\ ethStage = "NONE")

\* Unconditional Liveness under Symmetric Sanctions & Silent Issuers
LivenessSymmetric ==
    (escrowStage \in {"HELD_FINAL", "ESCALATED"}) ~> (escrowStage \in {"PAID", "REFUNDED"})

LivenessSpecSymmetric ==
    /\ Spec
    /\ WF_vars(EthFinalizeCommit)
    /\ WF_vars(VerifyFinalCommit)
    /\ WF_vars(VerifyFinalAbort)
    /\ WF_vars(GuardPaySeller)
    /\ WF_vars(GuardRefundBuyer)
    /\ WF_vars(EscalateHoldTimeout)
    /\ WF_vars(EthCancelEscalatedOrder)
    /\ WF_vars(VerifyTimeoutCancel)
    /\ WF_vars(CustodianRecoverPaid)
    /\ WF_vars(CustodianRecoverRefund)

=============================================================================
