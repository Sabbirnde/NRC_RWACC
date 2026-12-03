--------------------------- MODULE PolicyC_Unified ---------------------------
(*
  Unified Formal Specification for Policy C (RQ1, RQ3, RQ4, RQ5):
  Consolidates ALL adversarial behaviors previously split across
  PolicyC_VersionedEpoch.tla, PolicyC_MultiTrade.tla, and
  PolicyC_TimeoutAndContention.tla into ONE machine-checked module:

    1. Per-Trade Buyer Eligibility & Monotonic Versioned Authority Epochs (RQ1)
       - Pre-commit revocation -> HOLD -> ABORT_FINAL | COMMIT_AUTH override
       - Unfinalized Ethereum commit-window revocation -> HOLD pending finality/reorg
       - Post-finality revocation -> PROSPECTIVE_REVOKE (canonical commit stands)
       - Silent / unresponsive issuer adversary (IssuerBecomesSilent)

    2. Dual-Chain Unfinalized Execution & Shared Reorg Budget (RQ4)
       - Polygon PoS USDC escrow: UNFUNDED -> HELD_UNFINAL -> HELD_FINAL (+ PolReorgFunding)
       - Ethereum share commit: NONE -> PENDING -> FINAL (+ EthReorgCommit)

    3. Adversarial Message Network & Cryptographic Authentication (RQ4)
       - Explicit msgs bag with duplicate/out-of-order delivery (DeliverAdversarialMessage)
       - Forged witness/issuer attestations (sigValid = FALSE across Commit/Abort/Cancel)
       - Stale-epoch replays (epoch < orderEpoch[t]) & cross-trade isolation (m.trade = t)

    4. Finite Seller Inventory Contention & Hold-Timeout Custodian Recovery (RQ5)
       - Multiple buyers (TradeSet) competing for finite InitialSupply
       - Atomic per-trade reservations (ReserveShares) preventing oversell (S6)
       - Bounded timeout escalation (EscalateHoldTimeout -> EthCancelEscalatedOrder
         -> VerifyTimeoutCancel -> CustodianRecoverRefund | CustodianRecoverPaid)
         proving BOTH Safety (S1-S6) and Unconditional Recovery Liveness (L1)!
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    TradeSet,       \* e.g. {"t1", "t2"}
    MaxEpoch,       \* e.g. 3 (allows order@1 -> revoke@2 -> override@3)
    MaxReorgs,      \* Shared reorg budget across Ethereum & Polygon PoS
    InitialSupply,  \* Finite seller share supply (e.g. 1 < |TradeSet|)
    MaxTampered,    \* Budget for forged/stale relayer message injections (e.g. 1 or 2)
    MaxDups         \* Budget for adversarial duplicate/out-of-order replays (e.g. 1 or 2)

VARIABLES
    authorityEpoch,     \* Global monotonic issuer authority epoch (1..MaxEpoch)
    buyerEligible,      \* [TradeSet -> BOOLEAN] per-trade buyer KYC status
    sellerBalance,      \* 0..InitialSupply remaining in seller custody
    buyerShares,        \* [TradeSet -> 0..1] shares transferred/pending out of seller custody
    reserved,           \* [TradeSet -> 0..1] atomic seller inventory reservation per trade
    orderPlaced,        \* [TradeSet -> BOOLEAN]
    orderEpoch,         \* [TradeSet -> 0..MaxEpoch]
    orderCancelledEth,  \* [TradeSet -> BOOLEAN] finalized Ethereum timeout/cancel gate
    preCommitRevoked,   \* [TradeSet -> BOOLEAN] revoked while ethStage[t] = "NONE"
    issuerDecision,     \* [TradeSet -> {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}]
    decisionEpoch,      \* [TradeSet -> 0..MaxEpoch]
    decisionFinalized,  \* [TradeSet -> BOOLEAN]
    ethStage,           \* [TradeSet -> {"NONE", "PENDING", "FINAL"}]
    commitEpoch,        \* [TradeSet -> 0..MaxEpoch]
    escrowStage,        \* [TradeSet -> {"UNFUNDED", "HELD_UNFINAL", "HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}]
    issuerSilent,       \* [TradeSet -> BOOLEAN]
    verifiedKind,       \* [TradeSet -> {"NONE", "COMMIT", "ABORT", "TIMEOUT_CANCEL"}]
    verifiedEpoch,      \* [TradeSet -> 0..MaxEpoch]
    paidCount,          \* [TradeSet -> 0..2]
    refundCount,        \* [TradeSet -> 0..2]
    receiptIssued,      \* [TradeSet -> {"NONE", "PAID", "REFUNDED"}]
    reorgsUsed,         \* 0..MaxReorgs
    dupsUsed,           \* 0..MaxDups
    tamperedInjected,   \* 0..MaxTampered
    tamperedBlocked,    \* 0..MaxTampered
    msgs                \* Set of [kind, trade, epoch, sigValid, dup]

vars == <<
    authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
    orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
    issuerDecision, decisionEpoch, decisionFinalized,
    ethStage, commitEpoch, escrowStage, issuerSilent,
    verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
    reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs
>>

RECURSIVE SumOver(_, _)
SumOver(f, S) ==
    IF S = {} THEN 0
    ELSE LET x == CHOOSE y \in S : TRUE
         IN f[x] + SumOver(f, S \ {x})

TotalReserved == SumOver(reserved, TradeSet)
TotalBuyerShares == SumOver(buyerShares, TradeSet)
AvailableSellerShares == sellerBalance - TotalReserved

ShareOwner(t) == IF ethStage[t] = "FINAL" THEN "BUYER" ELSE "SELLER"
EscrowFinalized(t) == escrowStage[t] \in {"HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}

TypeOK ==
    /\ authorityEpoch \in 1..MaxEpoch
    /\ buyerEligible \in [TradeSet -> BOOLEAN]
    /\ sellerBalance \in 0..InitialSupply
    /\ buyerShares \in [TradeSet -> 0..1]
    /\ reserved \in [TradeSet -> 0..1]
    /\ orderPlaced \in [TradeSet -> BOOLEAN]
    /\ orderEpoch \in [TradeSet -> 0..MaxEpoch]
    /\ orderCancelledEth \in [TradeSet -> BOOLEAN]
    /\ preCommitRevoked \in [TradeSet -> BOOLEAN]
    /\ issuerDecision \in [TradeSet -> {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}]
    /\ decisionEpoch \in [TradeSet -> 0..MaxEpoch]
    /\ decisionFinalized \in [TradeSet -> BOOLEAN]
    /\ ethStage \in [TradeSet -> {"NONE", "PENDING", "FINAL"}]
    /\ commitEpoch \in [TradeSet -> 0..MaxEpoch]
    /\ escrowStage \in [TradeSet -> {"UNFUNDED", "HELD_UNFINAL", "HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}]
    /\ issuerSilent \in [TradeSet -> BOOLEAN]
    /\ verifiedKind \in [TradeSet -> {"NONE", "COMMIT", "ABORT", "TIMEOUT_CANCEL"}]
    /\ verifiedEpoch \in [TradeSet -> 0..MaxEpoch]
    /\ paidCount \in [TradeSet -> 0..2]
    /\ refundCount \in [TradeSet -> 0..2]
    /\ receiptIssued \in [TradeSet -> {"NONE", "PAID", "REFUNDED"}]
    /\ reorgsUsed \in 0..MaxReorgs
    /\ dupsUsed \in 0..MaxDups
    /\ tamperedInjected \in 0..MaxTampered
    /\ tamperedBlocked \in 0..MaxTampered

Init ==
    /\ authorityEpoch = 1
    /\ buyerEligible = [t \in TradeSet |-> TRUE]
    /\ sellerBalance = InitialSupply
    /\ buyerShares = [t \in TradeSet |-> 0]
    /\ reserved = [t \in TradeSet |-> 0]
    /\ orderPlaced = [t \in TradeSet |-> FALSE]
    /\ orderEpoch = [t \in TradeSet |-> 0]
    /\ orderCancelledEth = [t \in TradeSet |-> FALSE]
    /\ preCommitRevoked = [t \in TradeSet |-> FALSE]
    /\ issuerDecision = [t \in TradeSet |-> "NONE"]
    /\ decisionEpoch = [t \in TradeSet |-> 0]
    /\ decisionFinalized = [t \in TradeSet |-> FALSE]
    /\ ethStage = [t \in TradeSet |-> "NONE"]
    /\ commitEpoch = [t \in TradeSet |-> 0]
    /\ escrowStage = [t \in TradeSet |-> "UNFUNDED"]
    /\ issuerSilent = [t \in TradeSet |-> FALSE]
    /\ verifiedKind = [t \in TradeSet |-> "NONE"]
    /\ verifiedEpoch = [t \in TradeSet |-> 0]
    /\ paidCount = [t \in TradeSet |-> 0]
    /\ refundCount = [t \in TradeSet |-> 0]
    /\ receiptIssued = [t \in TradeSet |-> "NONE"]
    /\ reorgsUsed = 0
    /\ dupsUsed = 0
    /\ tamperedInjected = 0
    /\ tamperedBlocked = 0
    /\ msgs = {}

PlaceOrder(t) ==
    /\ ~orderPlaced[t]
    /\ buyerEligible[t]
    /\ orderPlaced' = [orderPlaced EXCEPT ![t] = TRUE]
    /\ orderEpoch' = [orderEpoch EXCEPT ![t] = authorityEpoch]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "COMMIT_AUTH"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderCancelledEth, preCommitRevoked, ethStage, commitEpoch,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Seller reserves 1 share atomically against remaining unreserved supply
ReserveShares(t) ==
    /\ orderPlaced[t]
    /\ ~orderCancelledEth[t]
    /\ reserved[t] = 0
    /\ ethStage[t] = "NONE"
    /\ issuerDecision[t] /= "ABORT_FINAL"
    /\ AvailableSellerShares >= 1
    /\ reserved' = [reserved EXCEPT ![t] = 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Polygon PoS escrow funding enters unfinalized window first (subject to PolReorgFunding)
FundEscrowUnfinalized(t) ==
    /\ orderPlaced[t]
    /\ escrowStage[t] = "UNFUNDED"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "HELD_UNFINAL"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Polygon PoS finality confirms USDC escrow deposit
FinalizeEscrowFunding(t) ==
    /\ escrowStage[t] = "HELD_UNFINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "HELD_FINAL"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Polygon PoS chain reorg drops unfinalized funding back to UNFUNDED
PolReorgFunding(t) ==
    /\ escrowStage[t] = "HELD_UNFINAL"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "UNFUNDED"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Per-trade buyer eligibility revocation (RQ1): partitions cleanly across pre-commit / pending / finalized
RevokeBuyer(t) ==
    /\ orderPlaced[t]
    /\ buyerEligible[t]
    /\ authorityEpoch < MaxEpoch
    /\ authorityEpoch' = authorityEpoch + 1
    /\ buyerEligible' = [buyerEligible EXCEPT ![t] = FALSE]
    /\ IF ethStage[t] = "NONE" /\ issuerDecision[t] /= "ABORT_FINAL"
       THEN /\ preCommitRevoked' = [preCommitRevoked EXCEPT ![t] = TRUE]
            /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "HOLD"]
            /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch + 1]
            /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = FALSE]
       ELSE IF ethStage[t] = "PENDING"
            THEN \* Unfinalized window: place HOLD until finality or EthReorgCommit settles race
                 /\ UNCHANGED preCommitRevoked
                 /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "HOLD"]
                 /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch + 1]
                 /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = FALSE]
            ELSE \* Post-finality (or already aborted): prospective only
                 /\ UNCHANGED <<preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized>>
    /\ UNCHANGED <<sellerBalance, buyerShares, reserved, orderPlaced, orderEpoch,
                   orderCancelledEth, ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Adversary silences issuer on active unsettled trade t (forces timeout recovery path for L1)
IssuerBecomesSilent(t) ==
    /\ orderPlaced[t]
    /\ ~issuerSilent[t]
    /\ escrowStage[t] \notin {"PAID", "REFUNDED"}
    /\ issuerDecision[t] /= "ABORT_FINAL"
    /\ issuerSilent' = [issuerSilent EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Responsive issuer resolves HOLD -> ABORT_FINAL when no Ethereum commit exists; frees reservation
IssuerResolveHoldToAbort(t) ==
    /\ orderPlaced[t]
    /\ ~issuerSilent[t]
    /\ ethStage[t] = "NONE"
    /\ ~buyerEligible[t]
    /\ issuerDecision[t] = "HOLD"
    /\ preCommitRevoked' = [preCommitRevoked EXCEPT ![t] = TRUE]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "ABORT_FINAL"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = TRUE]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ msgs' = msgs \cup {[kind |-> "ABORT_FINAL", trade |-> t, epoch |-> authorityEpoch, sigValid |-> TRUE, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, orderCancelledEth, ethStage, commitEpoch,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked>>

\* Responsive issuer resolves HOLD -> COMMIT_AUTH override at strictly higher epoch
IssuerResolveHoldToCommit(t) ==
    /\ orderPlaced[t]
    /\ ~issuerSilent[t]
    /\ ~orderCancelledEth[t]
    /\ ethStage[t] = "NONE"
    /\ issuerDecision[t] = "HOLD"
    /\ escrowStage[t] \notin {"PAID", "REFUNDED"}
    /\ authorityEpoch < MaxEpoch
    /\ authorityEpoch' = authorityEpoch + 1
    /\ buyerEligible' = [buyerEligible EXCEPT ![t] = TRUE]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "COMMIT_AUTH"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch + 1]
    /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<sellerBalance, buyerShares, reserved, orderPlaced, orderEpoch,
                   orderCancelledEth, preCommitRevoked, ethStage, commitEpoch,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Ethereum proposes share transfer in unfinalized block while authorized & shares available
EthProposeCommit(t) ==
    /\ orderPlaced[t]
    /\ ~orderCancelledEth[t]
    /\ escrowStage[t] \in {"HELD_UNFINAL", "HELD_FINAL"}
    /\ ethStage[t] = "NONE"
    /\ buyerEligible[t]
    /\ issuerDecision[t] = "COMMIT_AUTH"
    /\ decisionFinalized[t]
    /\ (AvailableSellerShares + reserved[t]) >= 1
    /\ sellerBalance' = sellerBalance - 1
    /\ buyerShares' = [buyerShares EXCEPT ![t] = 1]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ ethStage' = [ethStage EXCEPT ![t] = "PENDING"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = decisionEpoch[t]]
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_UNFINAL", trade |-> t, epoch |-> decisionEpoch[t], sigValid |-> TRUE, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, orderPlaced, orderEpoch, orderCancelledEth,
                   preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked>>

\* Ethereum reorg drops unfinalized share transfer & restores seller balance (stale UNFINAL msg stays in msgs)
EthReorgCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ sellerBalance' = sellerBalance + buyerShares[t]
    /\ buyerShares' = [buyerShares EXCEPT ![t] = 0]
    /\ ethStage' = [ethStage EXCEPT ![t] = "NONE"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = 0]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, reserved, orderPlaced, orderEpoch,
                   orderCancelledEth, preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Ethereum finalizes canonical share transfer
EthFinalizeCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ ethStage' = [ethStage EXCEPT ![t] = "FINAL"]
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_FINAL", trade |-> t, epoch |-> commitEpoch[t], sigValid |-> TRUE, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, commitEpoch,
                   escrowStage, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked>>

\* Adversarial message duplication & out-of-order replay in network bag (bounded by MaxDups)
DeliverAdversarialMessage(t) ==
    /\ orderPlaced[t]
    /\ dupsUsed < MaxDups
    /\ \E m \in msgs :
        /\ m.trade = t
        /\ ~m.dup
        /\ LET dupMsg == [kind |-> m.kind, trade |-> m.trade, epoch |-> m.epoch, sigValid |-> m.sigValid, dup |-> TRUE]
           IN /\ dupMsg \notin msgs
              /\ msgs' = msgs \cup {dupMsg}
              /\ dupsUsed' = dupsUsed + 1
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, tamperedInjected, tamperedBlocked>>

\* Adversarial forged witness/issuer attestation (invalid signature across commit/abort/cancel)
InjectForgedAttestation(t) ==
    /\ orderPlaced[t]
    /\ tamperedInjected < MaxTampered
    /\ \E k \in {"ETH_COMMIT_FINAL", "ABORT_FINAL", "ETH_CANCEL_FINAL"} :
        LET forged == [kind |-> k, trade |-> t, epoch |-> 0, sigValid |-> FALSE, dup |-> FALSE]
        IN /\ forged \notin msgs
           /\ msgs' = msgs \cup {forged}
           /\ tamperedInjected' = tamperedInjected + 1
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedBlocked>>

\* Adversarial stale-epoch replay (valid signature from earlier authority epoch < orderEpoch[t])
InjectStaleEpochCommit(t) ==
    /\ orderPlaced[t]
    /\ orderEpoch[t] > 1
    /\ tamperedInjected < MaxTampered
    /\ LET stale == [kind |-> "ETH_COMMIT_FINAL", trade |-> t, epoch |-> orderEpoch[t] - 1, sigValid |-> TRUE, dup |-> FALSE]
       IN /\ stale \notin msgs
          /\ msgs' = msgs \cup {stale}
          /\ tamperedInjected' = tamperedInjected + 1
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedBlocked>>

\* Verifier explicitly logs rejection of forged or stale-epoch messages without mutating settlement
RejectTamperedMessage(t) ==
    /\ tamperedBlocked < tamperedInjected
    /\ \E m \in msgs :
        /\ m.trade = t
        /\ (~m.sigValid \/ m.epoch < orderEpoch[t])
    /\ tamperedBlocked' = tamperedBlocked + 1
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, msgs>>

\* Evidence Verifier: accepts ONLY finalized authentic Ethereum commit matching trade & valid epoch
VerifyFinalCommit(t) ==
    /\ verifiedKind[t] = "NONE"
    /\ ethStage[t] = "FINAL"
    /\ \E m \in msgs :
        /\ m.kind = "ETH_COMMIT_FINAL"
        /\ m.trade = t
        /\ m.sigValid
        /\ m.epoch = commitEpoch[t]
        /\ m.epoch >= orderEpoch[t]
    /\ verifiedKind' = [verifiedKind EXCEPT ![t] = "COMMIT"]
    /\ verifiedEpoch' = [verifiedEpoch EXCEPT ![t] = commitEpoch[t]]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Evidence Verifier: accepts ONLY finalized authentic abort proof with confirmed no share commit
VerifyFinalAbort(t) ==
    /\ verifiedKind[t] = "NONE"
    /\ ethStage[t] = "NONE"
    /\ ShareOwner(t) = "SELLER"
    /\ \E m \in msgs :
        /\ m.kind = "ABORT_FINAL"
        /\ m.trade = t
        /\ m.sigValid
        /\ decisionFinalized[t]
        /\ m.epoch = decisionEpoch[t]
        /\ m.epoch >= orderEpoch[t]
    /\ verifiedKind' = [verifiedKind EXCEPT ![t] = "ABORT"]
    /\ verifiedEpoch' = [verifiedEpoch EXCEPT ![t] = decisionEpoch[t]]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Normal settlement guard payout (requires finalized escrow + verified final commit)
GuardPaySeller(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ verifiedKind[t] = "COMMIT"
    /\ verifiedEpoch[t] >= orderEpoch[t]
    /\ verifiedEpoch[t] > 0
    /\ receiptIssued[t] = "NONE"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "PAID"]
    /\ paidCount' = [paidCount EXCEPT ![t] = paidCount[t] + 1]
    /\ receiptIssued' = [receiptIssued EXCEPT ![t] = "PAID"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   refundCount, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* Normal settlement guard refund (requires finalized escrow + verified final abort + no share commit)
GuardRefundBuyer(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ verifiedKind[t] = "ABORT"
    /\ verifiedEpoch[t] >= orderEpoch[t]
    /\ verifiedEpoch[t] > 0
    /\ ethStage[t] = "NONE"
    /\ receiptIssued[t] = "NONE"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "REFUNDED"]
    /\ refundCount' = [refundCount EXCEPT ![t] = refundCount[t] + 1]
    /\ receiptIssued' = [receiptIssued EXCEPT ![t] = "REFUNDED"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

\* =========================================================================
\* RQ5 Bounded Hold-Timeout Escalation & Cross-Chain Custodian Recovery
\* =========================================================================

EscalateHoldTimeout(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "ESCALATED"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

EthCancelEscalatedOrder(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ ~orderCancelledEth[t]
    /\ ethStage[t] = "NONE"
    /\ orderCancelledEth' = [orderCancelledEth EXCEPT ![t] = TRUE]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ msgs' = msgs \cup {[kind |-> "ETH_CANCEL_FINAL", trade |-> t, epoch |-> authorityEpoch, sigValid |-> TRUE, dup |-> FALSE]}
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   verifiedKind, verifiedEpoch, paidCount, refundCount, receiptIssued,
                   reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked>>

VerifyTimeoutCancel(t) ==
    /\ verifiedKind[t] = "NONE"
    /\ orderCancelledEth[t]
    /\ ethStage[t] = "NONE"
    /\ \E m \in msgs :
        /\ m.kind = "ETH_CANCEL_FINAL"
        /\ m.trade = t
        /\ m.sigValid
        /\ m.epoch >= orderEpoch[t]
        /\ verifiedKind' = [verifiedKind EXCEPT ![t] = "TIMEOUT_CANCEL"]
        /\ verifiedEpoch' = [verifiedEpoch EXCEPT ![t] = m.epoch]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, receiptIssued, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

CustodianRecoverPaid(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ verifiedKind[t] = "COMMIT"
    /\ verifiedEpoch[t] >= orderEpoch[t]
    /\ verifiedEpoch[t] > 0
    /\ ethStage[t] = "FINAL"
    /\ receiptIssued[t] = "NONE"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "PAID"]
    /\ paidCount' = [paidCount EXCEPT ![t] = paidCount[t] + 1]
    /\ receiptIssued' = [receiptIssued EXCEPT ![t] = "PAID"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   refundCount, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

CustodianRecoverRefund(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ ethStage[t] = "NONE"
    /\ verifiedKind[t] \in {"ABORT", "TIMEOUT_CANCEL"}
    /\ verifiedEpoch[t] >= orderEpoch[t]
    /\ verifiedEpoch[t] > 0
    /\ receiptIssued[t] = "NONE"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "REFUNDED"]
    /\ refundCount' = [refundCount EXCEPT ![t] = refundCount[t] + 1]
    /\ receiptIssued' = [receiptIssued EXCEPT ![t] = "REFUNDED"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   ethStage, commitEpoch, issuerSilent, verifiedKind, verifiedEpoch,
                   paidCount, reorgsUsed, dupsUsed, tamperedInjected, tamperedBlocked, msgs>>

TerminalStutter ==
    /\ \A t \in TradeSet : escrowStage[t] \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

Next ==
    \/ TerminalStutter
    \/ \E t \in TradeSet :
        \/ PlaceOrder(t)
        \/ ReserveShares(t)
        \/ FundEscrowUnfinalized(t)
        \/ FinalizeEscrowFunding(t)
        \/ PolReorgFunding(t)
        \/ RevokeBuyer(t)
        \/ IssuerBecomesSilent(t)
        \/ IssuerResolveHoldToAbort(t)
        \/ IssuerResolveHoldToCommit(t)
        \/ EthProposeCommit(t)
        \/ EthReorgCommit(t)
        \/ EthFinalizeCommit(t)
        \/ DeliverAdversarialMessage(t)
        \/ InjectForgedAttestation(t)
        \/ InjectStaleEpochCommit(t)
        \/ RejectTamperedMessage(t)
        \/ VerifyFinalCommit(t)
        \/ VerifyFinalAbort(t)
        \/ GuardPaySeller(t)
        \/ GuardRefundBuyer(t)
        \/ EscalateHoldTimeout(t)
        \/ EthCancelEscalatedOrder(t)
        \/ VerifyTimeoutCancel(t)
        \/ CustodianRecoverPaid(t)
        \/ CustodianRecoverRefund(t)

Spec == Init /\ [][Next]_vars

\* Combined S1-S6 Safety + Cryptographic & Verifier Integrity Invariants
SafetyInvariantUnified ==
    /\ TypeOK
    /\ sellerBalance >= 0
    /\ TotalReserved <= sellerBalance
    /\ (sellerBalance + TotalBuyerShares) = InitialSupply
    /\ tamperedBlocked <= tamperedInjected
    /\ \A t \in TradeSet :
        \* S6 Exact Ownership Tracking
        /\ (buyerShares[t] = 1) <=> (ethStage[t] \in {"PENDING", "FINAL"})
        \* S1 Mutual Exclusion & Idempotent Conservation
        /\ paidCount[t] <= 1
        /\ refundCount[t] <= 1
        /\ (paidCount[t] + refundCount[t]) <= 1
        /\ ~(escrowStage[t] = "PAID" /\ refundCount[t] > 0)
        /\ ~(escrowStage[t] = "REFUNDED" /\ paidCount[t] > 0)
        \* S2 No Payout Without Finalized Valid Share Transfer
        /\ (escrowStage[t] = "PAID") =>
            (ethStage[t] = "FINAL" /\ ShareOwner(t) = "BUYER" /\ verifiedKind[t] = "COMMIT")
        \* S3 No Refund or Order Cancel After Canonical Ownership Transfer
        /\ (ShareOwner(t) = "BUYER" \/ ethStage[t] = "FINAL") =>
            (escrowStage[t] /= "REFUNDED" /\ ~orderCancelledEth[t])
        \* S4 Authorization Compliance on Pre-Commit Revocation
        /\ (escrowStage[t] = "PAID" /\ preCommitRevoked[t]) =>
            (commitEpoch[t] > orderEpoch[t] /\ verifiedEpoch[t] > orderEpoch[t] /\ issuerDecision[t] /= "ABORT_FINAL")
        \* S5 Replay, Finality, Receipt & Verifier Cryptographic Integrity
        /\ (escrowStage[t] = "PAID") => (EscrowFinalized(t) /\ receiptIssued[t] = "PAID")
        /\ (escrowStage[t] = "REFUNDED") =>
            (EscrowFinalized(t) /\ receiptIssued[t] = "REFUNDED" /\ ethStage[t] = "NONE")
        /\ (escrowStage[t] \in {"PAID", "REFUNDED"}) => orderPlaced[t]
        /\ (verifiedKind[t] = "COMMIT") =>
            (\E m \in msgs : m.kind = "ETH_COMMIT_FINAL" /\ m.trade = t /\ m.sigValid /\ m.epoch = commitEpoch[t] /\ m.epoch >= orderEpoch[t] /\ ethStage[t] = "FINAL")
        /\ (verifiedKind[t] = "ABORT") =>
            (\E m \in msgs : m.kind = "ABORT_FINAL" /\ m.trade = t /\ m.sigValid /\ decisionFinalized[t] /\ m.epoch = decisionEpoch[t] /\ m.epoch >= orderEpoch[t] /\ ethStage[t] = "NONE")
        /\ (verifiedKind[t] = "TIMEOUT_CANCEL") =>
            (\E m \in msgs : m.kind = "ETH_CANCEL_FINAL" /\ m.trade = t /\ m.sigValid /\ orderCancelledEth[t] /\ m.epoch >= orderEpoch[t] /\ ethStage[t] = "NONE")

\* Unconditional Recovery Liveness (RQ5):
\* Every finalized funded/escalated escrow terminates WITHOUT assuming issuer responsiveness or fairness!
LivenessUnified ==
    \A t \in TradeSet :
        (escrowStage[t] \in {"HELD_FINAL", "ESCALATED"}) ~> (escrowStage[t] \in {"PAID", "REFUNDED"})

LivenessSpecUnified ==
    /\ Spec
    /\ \A t \in TradeSet :
        /\ WF_vars(EthFinalizeCommit(t))
        /\ WF_vars(VerifyFinalCommit(t))
        /\ WF_vars(VerifyFinalAbort(t))
        /\ WF_vars(VerifyTimeoutCancel(t))
        /\ WF_vars(GuardPaySeller(t))
        /\ WF_vars(GuardRefundBuyer(t))
        /\ WF_vars(EscalateHoldTimeout(t))
        /\ WF_vars(EthCancelEscalatedOrder(t))
        /\ WF_vars(CustodianRecoverPaid(t))
        /\ WF_vars(CustodianRecoverRefund(t))

=============================================================================
