-------------------------- MODULE PolicyC_MultiTrade --------------------------
(*
  Advanced Formal Model: Multi-Trade Concurrent Policy C
  Models:
    - Multiple concurrent trades (TradeSet) sharing a single buyer + monotonic authorityEpoch
    - Dual-chain unfinalized blocks & reorgs on BOTH Ethereum and Polygon PoS
    - Byzantine / tampered relayer injections (forged signatures, stale epochs)
    - Cross-trade non-interference and S1-S5 + Conditional Liveness L1
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    TradeSet,   \* e.g. {"t1", "t2"}
    MaxEpoch,   \* e.g. 3 or 4
    MaxReorgs   \* Total dual-chain reorg budget across Ethereum & Polygon PoS

VARIABLES
    buyerEligible,      \* Global KYC eligibility of shared buyer
    authorityEpoch,     \* Global monotonic issuer authority epoch
    orderPlaced,        \* [TradeSet -> BOOLEAN]
    orderEpoch,         \* [TradeSet -> 0..MaxEpoch]
    preCommitRevoked,   \* [TradeSet -> BOOLEAN]
    issuerDecision,     \* [TradeSet -> {"NONE", "COMMIT_AUTH", "ABORT_FINAL", "HOLD"}]
    decisionEpoch,      \* [TradeSet -> 0..MaxEpoch]
    decisionFinalized,  \* [TradeSet -> BOOLEAN]
    ethStage,           \* [TradeSet -> {"NONE", "PENDING", "FINAL"}]
    commitEpoch,        \* [TradeSet -> 0..MaxEpoch]
    escrowStage,        \* [TradeSet -> {"UNFUNDED", "HELD_UNFINAL", "HELD_FINAL", "PAID", "REFUNDED"}]
    paidCount,          \* [TradeSet -> 0..2]
    refundCount,        \* [TradeSet -> 0..2]
    verifiedKind,       \* [TradeSet -> {"NONE", "COMMIT", "ABORT"}]
    reorgsUsed,         \* 0..MaxReorgs (covers both Ethereum & Polygon PoS reorgs)
    tamperedBlocked,    \* Count of invalid/forged relayer messages rejected
    msgs                \* Set of cross-chain messages [kind, trade, epoch, sigValid]

vars == <<
    buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
    issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
    escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs
>>

Init ==
    /\ buyerEligible = TRUE
    /\ authorityEpoch = 1
    /\ orderPlaced = [t \in TradeSet |-> FALSE]
    /\ orderEpoch = [t \in TradeSet |-> 0]
    /\ preCommitRevoked = [t \in TradeSet |-> FALSE]
    /\ issuerDecision = [t \in TradeSet |-> "NONE"]
    /\ decisionEpoch = [t \in TradeSet |-> 0]
    /\ decisionFinalized = [t \in TradeSet |-> FALSE]
    /\ ethStage = [t \in TradeSet |-> "NONE"]
    /\ commitEpoch = [t \in TradeSet |-> 0]
    /\ escrowStage = [t \in TradeSet |-> "UNFUNDED"]
    /\ paidCount = [t \in TradeSet |-> 0]
    /\ refundCount = [t \in TradeSet |-> 0]
    /\ verifiedKind = [t \in TradeSet |-> "NONE"]
    /\ reorgsUsed = 0
    /\ tamperedBlocked = 0
    /\ msgs = {}

PlaceOrder(t) ==
    /\ ~orderPlaced[t]
    /\ buyerEligible
    /\ orderPlaced' = [orderPlaced EXCEPT ![t] = TRUE]
    /\ orderEpoch' = [orderEpoch EXCEPT ![t] = authorityEpoch]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "COMMIT_AUTH"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, preCommitRevoked, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

FundEscrowUnfinalized(t) ==
    /\ orderPlaced[t]
    /\ escrowStage[t] = "UNFUNDED"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "HELD_UNFINAL"]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

FinalizeEscrowFunding(t) ==
    /\ escrowStage[t] = "HELD_UNFINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "HELD_FINAL"]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

\* Polygon PoS reorg drops unfinalized escrow funding back to UNFUNDED
PolReorgFunding(t) ==
    /\ escrowStage[t] = "HELD_UNFINAL"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "UNFUNDED"]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   paidCount, refundCount, verifiedKind, tamperedBlocked, msgs>>

\* Global buyer eligibility revocation updates ALL active pre-finality trades without touching finalized commits!
RevokeBuyerGlobal ==
    /\ \E t \in TradeSet : orderPlaced[t]
    /\ buyerEligible
    /\ authorityEpoch < MaxEpoch
    /\ buyerEligible' = FALSE
    /\ authorityEpoch' = authorityEpoch + 1
    /\ preCommitRevoked' = [t \in TradeSet |->
        IF orderPlaced[t] /\ ethStage[t] = "NONE"
        THEN TRUE
        ELSE preCommitRevoked[t]]
    /\ issuerDecision' = [t \in TradeSet |->
        IF orderPlaced[t] /\ ethStage[t] /= "FINAL" /\ issuerDecision[t] /= "ABORT_FINAL"
        THEN "HOLD"
        ELSE issuerDecision[t]]
    /\ decisionEpoch' = [t \in TradeSet |->
        IF orderPlaced[t] /\ ethStage[t] /= "FINAL" /\ issuerDecision[t] /= "ABORT_FINAL"
        THEN authorityEpoch + 1
        ELSE decisionEpoch[t]]
    /\ decisionFinalized' = [t \in TradeSet |->
        IF orderPlaced[t] /\ ethStage[t] /= "FINAL" /\ issuerDecision[t] /= "ABORT_FINAL"
        THEN FALSE
        ELSE decisionFinalized[t]]
    /\ UNCHANGED <<orderPlaced, orderEpoch, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

IssuerResolveHoldToAbort(t) ==
    /\ orderPlaced[t]
    /\ ethStage[t] = "NONE"
    /\ ~buyerEligible
    /\ issuerDecision[t] = "HOLD"
    /\ preCommitRevoked' = [preCommitRevoked EXCEPT ![t] = TRUE]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "ABORT_FINAL"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ decisionFinalized' = [decisionFinalized EXCEPT ![t] = TRUE]
    /\ msgs' = msgs \cup {[kind |-> "ABORT_FINAL", trade |-> t, epoch |-> authorityEpoch, sigValid |-> TRUE]}
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked>>

EthProposeCommit(t) ==
    /\ orderPlaced[t]
    /\ escrowStage[t] \in {"HELD_UNFINAL", "HELD_FINAL"}
    /\ ethStage[t] = "NONE"
    /\ buyerEligible
    /\ issuerDecision[t] = "COMMIT_AUTH"
    /\ decisionFinalized[t]
    /\ ethStage' = [ethStage EXCEPT ![t] = "PENDING"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = decisionEpoch[t]]
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_UNFINAL", trade |-> t, epoch |-> decisionEpoch[t], sigValid |-> TRUE]}
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked>>

\* Ethereum reorg drops unfinalized share transfer (stale unfinalized message remains in msgs)
EthReorgCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ ethStage' = [ethStage EXCEPT ![t] = "NONE"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = 0]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized,
                   escrowStage, paidCount, refundCount, verifiedKind, tamperedBlocked, msgs>>

EthFinalizeCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ ethStage' = [ethStage EXCEPT ![t] = "FINAL"]
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_FINAL", trade |-> t, epoch |-> commitEpoch[t], sigValid |-> TRUE]}
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked>>

\* Byzantine relayer injects tampered/unsigned or stale-epoch commit message
InjectTamperedMessage(t) ==
    /\ orderPlaced[t]
    /\ tamperedBlocked < 1
    /\ msgs' = msgs \cup {[kind |-> "ETH_COMMIT_FINAL", trade |-> t, epoch |-> 0, sigValid |-> FALSE]}
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, tamperedBlocked>>

RejectTamperedMessage(t) ==
    /\ tamperedBlocked < 1
    /\ \E m \in msgs :
        /\ m.trade = t
        /\ (~m.sigValid \/ m.epoch < orderEpoch[t])
    /\ tamperedBlocked' = tamperedBlocked + 1
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, verifiedKind, reorgsUsed, msgs>>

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
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, reorgsUsed, tamperedBlocked, msgs>>

VerifyFinalAbort(t) ==
    /\ verifiedKind[t] = "NONE"
    /\ ethStage[t] = "NONE"
    /\ \E m \in msgs :
        /\ m.kind = "ABORT_FINAL"
        /\ m.trade = t
        /\ m.sigValid
        /\ decisionFinalized[t]
        /\ m.epoch = decisionEpoch[t]
        /\ m.epoch >= orderEpoch[t]
    /\ verifiedKind' = [verifiedKind EXCEPT ![t] = "ABORT"]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, reorgsUsed, tamperedBlocked, msgs>>

GuardPaySeller(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ verifiedKind[t] = "COMMIT"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "PAID"]
    /\ paidCount' = [paidCount EXCEPT ![t] = paidCount[t] + 1]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   refundCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

GuardRefundBuyer(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ verifiedKind[t] = "ABORT"
    /\ ethStage[t] = "NONE"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "REFUNDED"]
    /\ refundCount' = [refundCount EXCEPT ![t] = refundCount[t] + 1]
    /\ UNCHANGED <<buyerEligible, authorityEpoch, orderPlaced, orderEpoch, preCommitRevoked,
                   issuerDecision, decisionEpoch, decisionFinalized, ethStage, commitEpoch,
                   paidCount, verifiedKind, reorgsUsed, tamperedBlocked, msgs>>

TerminalStutter ==
    /\ \A t \in TradeSet :
        \/ escrowStage[t] \in {"PAID", "REFUNDED"}
        \/ (~orderPlaced[t] /\ ~buyerEligible)
    /\ UNCHANGED vars

Next ==
    \/ RevokeBuyerGlobal
    \/ TerminalStutter
    \/ \E t \in TradeSet :
        \/ PlaceOrder(t)
        \/ FundEscrowUnfinalized(t)
        \/ FinalizeEscrowFunding(t)
        \/ PolReorgFunding(t)
        \/ IssuerResolveHoldToAbort(t)
        \/ EthProposeCommit(t)
        \/ EthReorgCommit(t)
        \/ EthFinalizeCommit(t)
        \/ InjectTamperedMessage(t)
        \/ RejectTamperedMessage(t)
        \/ VerifyFinalCommit(t)
        \/ VerifyFinalAbort(t)
        \/ GuardPaySeller(t)
        \/ GuardRefundBuyer(t)

Spec == Init /\ [][Next]_vars

SafetyInvariantMulti ==
    \A t \in TradeSet :
        /\ paidCount[t] <= 1
        /\ refundCount[t] <= 1
        /\ (paidCount[t] + refundCount[t]) <= 1
        /\ (escrowStage[t] = "PAID") => (ethStage[t] = "FINAL")
        /\ (ethStage[t] = "FINAL") => (escrowStage[t] /= "REFUNDED")
        /\ (escrowStage[t] = "PAID" /\ preCommitRevoked[t]) =>
            (issuerDecision[t] = "COMMIT_AUTH" /\ decisionFinalized[t] /\ decisionEpoch[t] > orderEpoch[t])
        /\ (escrowStage[t] \in {"PAID", "REFUNDED"}) => orderPlaced[t]

LivenessMulti ==
    \A t \in TradeSet :
        (escrowStage[t] = "HELD_FINAL") ~> (escrowStage[t] \in {"PAID", "REFUNDED"})

LivenessSpecMulti ==
    /\ Spec
    /\ \A t \in TradeSet :
        /\ WF_vars(FinalizeEscrowFunding(t))
        /\ WF_vars(EthProposeCommit(t))
        /\ WF_vars(EthFinalizeCommit(t))
        /\ WF_vars(IssuerResolveHoldToAbort(t))
        /\ WF_vars(VerifyFinalCommit(t))
        /\ WF_vars(VerifyFinalAbort(t))
        /\ WF_vars(GuardPaySeller(t))
        /\ WF_vars(GuardRefundBuyer(t))

=============================================================================
