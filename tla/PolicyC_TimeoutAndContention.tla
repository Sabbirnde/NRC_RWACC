--------------------- MODULE PolicyC_TimeoutAndContention ---------------------
(*
  Formal Specification for RQ5 Extensions:
    1. Finite Seller Inventory Contention & Atomic Share Reservation (E8)
       - Multiple concurrent trades compete for finite InitialSupply.
       - Over-committed / unreserved funded escrows cannot over-transfer seller balance.
       - Aborted/cancelled reservations release locked seller inventory cleanly.
    2. Bounded Hold-Timeout Escalation & Custodian Arbitration Recovery (E8 / L1)
       - Silent or unresponsive issuer cannot deadlock funded escrow forever.
       - Timeout escalation on Polygon PoS synchronizes with Ethereum order cancellation/finality
         before custodian recovery executes REFUNDED or PAID (preventing S3 timeout races).
       - Proves BOTH Safety (S1-S6 Conservation) AND Unconditional Escrow Resolution
         WITHOUT fairness assumptions on manual issuer un-holding.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    TradeSet,       \* e.g. {"t1", "t2", "t3"}
    MaxEpoch,       \* e.g. 2 or 3
    MaxReorgs,      \* e.g. 1
    InitialSupply   \* Finite seller share supply, e.g. 2 (< |TradeSet| to force contention)

VARIABLES
    authorityEpoch,     \* Global monotonic issuer authority epoch (1..MaxEpoch)
    buyerEligible,      \* [TradeSet -> BOOLEAN] per-trade buyer KYC status
    sellerBalance,      \* 0..InitialSupply remaining in seller custody
    buyerShares,        \* [TradeSet -> 0..1] shares settled to buyer
    reserved,           \* [TradeSet -> 0..1] atomic inventory reservation
    orderPlaced,        \* [TradeSet -> BOOLEAN]
    orderEpoch,         \* [TradeSet -> 0..MaxEpoch]
    orderCancelledEth,  \* [TradeSet -> BOOLEAN] finalized timeout/cancel gate on Ethereum
    preCommitRevoked,   \* [TradeSet -> BOOLEAN]
    issuerDecision,     \* [TradeSet -> {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}]
    decisionEpoch,      \* [TradeSet -> 0..MaxEpoch]
    ethStage,           \* [TradeSet -> {"NONE", "PENDING", "FINAL"}]
    commitEpoch,        \* [TradeSet -> 0..MaxEpoch]
    escrowStage,        \* [TradeSet -> {"UNFUNDED", "HELD_FINAL", "ESCALATED", "PAID", "REFUNDED"}]
    issuerSilent,       \* [TradeSet -> BOOLEAN] adversary freezes issuer on trade t
    paidCount,          \* [TradeSet -> 0..2]
    refundCount,        \* [TradeSet -> 0..2]
    reorgsUsed          \* 0..MaxReorgs

vars == <<
    authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
    orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
    issuerDecision, decisionEpoch, ethStage, commitEpoch,
    escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed
>>

RECURSIVE SumOver(_, _)
SumOver(f, S) ==
    IF S = {} THEN 0
    ELSE LET x == CHOOSE y \in S : TRUE
         IN f[x] + SumOver(f, S \ {x})

TotalReserved == SumOver(reserved, TradeSet)
TotalBuyerShares == SumOver(buyerShares, TradeSet)
AvailableSellerShares == sellerBalance - TotalReserved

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
    /\ ethStage = [t \in TradeSet |-> "NONE"]
    /\ commitEpoch = [t \in TradeSet |-> 0]
    /\ escrowStage = [t \in TradeSet |-> "UNFUNDED"]
    /\ issuerSilent = [t \in TradeSet |-> FALSE]
    /\ paidCount = [t \in TradeSet |-> 0]
    /\ refundCount = [t \in TradeSet |-> 0]
    /\ reorgsUsed = 0

PlaceOrder(t) ==
    /\ ~orderPlaced[t]
    /\ buyerEligible[t]
    /\ orderPlaced' = [orderPlaced EXCEPT ![t] = TRUE]
    /\ orderEpoch' = [orderEpoch EXCEPT ![t] = authorityEpoch]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "COMMIT_AUTH"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderCancelledEth, preCommitRevoked, ethStage, commitEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Seller optionally reserves 1 unit atomically against remaining AvailableSellerShares
ReserveShares(t) ==
    /\ orderPlaced[t]
    /\ ~orderCancelledEth[t]
    /\ reserved[t] = 0
    /\ ethStage[t] = "NONE"
    /\ AvailableSellerShares >= 1
    /\ reserved' = [reserved EXCEPT ![t] = 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Buyer funds Polygon PoS USDC escrow even when unreserved (forces contention if InitialSupply exhausts!)
FundEscrowFinal(t) ==
    /\ orderPlaced[t]
    /\ escrowStage[t] = "UNFUNDED"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "HELD_FINAL"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Issuer revokes buyer eligibility for trade t -> holds/aborts if not yet committed on Ethereum
RevokeBuyer(t) ==
    /\ orderPlaced[t]
    /\ buyerEligible[t]
    /\ authorityEpoch < MaxEpoch
    /\ authorityEpoch' = authorityEpoch + 1
    /\ buyerEligible' = [buyerEligible EXCEPT ![t] = FALSE]
    /\ preCommitRevoked' = [preCommitRevoked EXCEPT ![t] =
        IF ethStage[t] = "NONE" THEN TRUE ELSE preCommitRevoked[t]]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] =
        IF ethStage[t] /= "FINAL" /\ issuerDecision[t] /= "ABORT_FINAL"
        THEN "HOLD" ELSE issuerDecision[t]]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] =
        IF ethStage[t] /= "FINAL" /\ issuerDecision[t] /= "ABORT_FINAL"
        THEN authorityEpoch + 1 ELSE decisionEpoch[t]]
    /\ UNCHANGED <<sellerBalance, buyerShares, reserved, orderPlaced, orderEpoch,
                   orderCancelledEth, ethStage, commitEpoch, escrowStage,
                   issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Adversary permanently silences issuer on trade t (stalls manual review!)
IssuerBecomesSilent(t) ==
    /\ orderPlaced[t]
    /\ ~issuerSilent[t]
    /\ issuerSilent' = [issuerSilent EXCEPT ![t] = TRUE]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   escrowStage, paidCount, refundCount, reorgsUsed>>

\* Responsive issuer resolves HOLD -> ABORT_FINAL and releases any held share reservation
IssuerResolveHoldAbort(t) ==
    /\ orderPlaced[t]
    /\ ~issuerSilent[t]
    /\ ethStage[t] = "NONE"
    /\ issuerDecision[t] = "HOLD"
    /\ preCommitRevoked' = [preCommitRevoked EXCEPT ![t] = TRUE]
    /\ issuerDecision' = [issuerDecision EXCEPT ![t] = "ABORT_FINAL"]
    /\ decisionEpoch' = [decisionEpoch EXCEPT ![t] = authorityEpoch]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, orderCancelledEth, ethStage, commitEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Ethereum share transfer requires:
\*   - Order active & not cancelled by hold-timeout
\*   - COMMIT_AUTH & buyerEligible
\*   - Sufficient spendable seller shares (AvailableSellerShares + reserved[t] >= 1)
EthProposeCommit(t) ==
    /\ orderPlaced[t]
    /\ ~orderCancelledEth[t]
    /\ escrowStage[t] \in {"HELD_FINAL", "ESCALATED"}
    /\ ethStage[t] = "NONE"
    /\ buyerEligible[t]
    /\ issuerDecision[t] = "COMMIT_AUTH"
    /\ (AvailableSellerShares + reserved[t]) >= 1
    /\ sellerBalance' = sellerBalance - 1
    /\ buyerShares' = [buyerShares EXCEPT ![t] = 1]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ ethStage' = [ethStage EXCEPT ![t] = "PENDING"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = decisionEpoch[t]]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, orderPlaced, orderEpoch,
                   orderCancelledEth, preCommitRevoked, issuerDecision, decisionEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Ethereum reorg rolls back an unfinalized share transfer (restores seller balance!)
EthReorgCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ reorgsUsed < MaxReorgs
    /\ reorgsUsed' = reorgsUsed + 1
    /\ sellerBalance' = sellerBalance + buyerShares[t]
    /\ buyerShares' = [buyerShares EXCEPT ![t] = 0]
    /\ ethStage' = [ethStage EXCEPT ![t] = "NONE"]
    /\ commitEpoch' = [commitEpoch EXCEPT ![t] = 0]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, reserved, orderPlaced, orderEpoch,
                   orderCancelledEth, preCommitRevoked, issuerDecision, decisionEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount>>

EthFinalizeCommit(t) ==
    /\ ethStage[t] = "PENDING"
    /\ ethStage' = [ethStage EXCEPT ![t] = "FINAL"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, commitEpoch,
                   escrowStage, issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Normal settlement paths (Guard / Witness / Proof)
NormalPaySeller(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ ethStage[t] = "FINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "PAID"]
    /\ paidCount' = [paidCount EXCEPT ![t] = paidCount[t] + 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, refundCount, reorgsUsed>>

NormalRefundBuyer(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ ethStage[t] = "NONE"
    /\ issuerDecision[t] = "ABORT_FINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "REFUNDED"]
    /\ refundCount' = [refundCount EXCEPT ![t] = refundCount[t] + 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, paidCount, reorgsUsed>>

\* =========================================================================
\* RQ5 Hold-Timeout Escalation & Cross-Chain Custodian Recovery Actions
\* =========================================================================

\* Any funded escrow can escalate once maxHoldReviewWindowBlocks elapses
\* (modeled without time guard so TLC explores aggressive/early escalation!).
EscalateHoldTimeout(t) ==
    /\ escrowStage[t] = "HELD_FINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "ESCALATED"]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, paidCount, refundCount, reorgsUsed>>

\* Before custodian refunds an escalated trade on Polygon PoS, Ethereum finalizes
\* timeout order cancellation (preventing late EthProposeCommit after Witness non-commit!).
\* Releases any reservation back to AvailableSellerShares.
EthCancelEscalatedOrder(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ ~orderCancelledEth[t]
    /\ ethStage[t] = "NONE"
    /\ orderCancelledEth' = [orderCancelledEth EXCEPT ![t] = TRUE]
    /\ reserved' = [reserved EXCEPT ![t] = 0]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares,
                   orderPlaced, orderEpoch, preCommitRevoked, issuerDecision, decisionEpoch,
                   ethStage, commitEpoch, escrowStage, issuerSilent,
                   paidCount, refundCount, reorgsUsed>>

\* If Ethereum share commit IS finalized, custodian + Witness Quorum MUST settle PAID (preserves S3)
CustodianRecoverPaid(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ ethStage[t] = "FINAL"
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "PAID"]
    /\ paidCount' = [paidCount EXCEPT ![t] = paidCount[t] + 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, refundCount, reorgsUsed>>

\* Custodian + Witness non-commit recovery executes REFUNDED only once Ethereum commit
\* is confirmed absent (ethStage="NONE") AND Ethereum order cancellation is finalized!
CustodianRecoverRefund(t) ==
    /\ escrowStage[t] = "ESCALATED"
    /\ ethStage[t] = "NONE"
    /\ (orderCancelledEth[t] \/ issuerDecision[t] = "ABORT_FINAL")
    /\ escrowStage' = [escrowStage EXCEPT ![t] = "REFUNDED"]
    /\ refundCount' = [refundCount EXCEPT ![t] = refundCount[t] + 1]
    /\ UNCHANGED <<authorityEpoch, buyerEligible, sellerBalance, buyerShares, reserved,
                   orderPlaced, orderEpoch, orderCancelledEth, preCommitRevoked,
                   issuerDecision, decisionEpoch, ethStage, commitEpoch,
                   issuerSilent, paidCount, reorgsUsed>>

TerminalStutter ==
    /\ \A t \in TradeSet : escrowStage[t] \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

Next ==
    \/ TerminalStutter
    \/ \E t \in TradeSet :
        \/ PlaceOrder(t)
        \/ ReserveShares(t)
        \/ FundEscrowFinal(t)
        \/ RevokeBuyer(t)
        \/ IssuerBecomesSilent(t)
        \/ IssuerResolveHoldAbort(t)
        \/ EthProposeCommit(t)
        \/ EthReorgCommit(t)
        \/ EthFinalizeCommit(t)
        \/ NormalPaySeller(t)
        \/ NormalRefundBuyer(t)
        \/ EscalateHoldTimeout(t)
        \/ EthCancelEscalatedOrder(t)
        \/ CustodianRecoverPaid(t)
        \/ CustodianRecoverRefund(t)

Spec == Init /\ [][Next]_vars

\* Safety Invariants S1-S5 + S6 Inventory Conservation & Non-Oversubscription
SafetyInvariantContention ==
    /\ sellerBalance >= 0
    /\ TotalReserved <= sellerBalance
    /\ (sellerBalance + TotalBuyerShares) = InitialSupply
    /\ \A t \in TradeSet :
        /\ paidCount[t] <= 1
        /\ refundCount[t] <= 1
        /\ (paidCount[t] + refundCount[t]) <= 1
        /\ (escrowStage[t] = "PAID") => (ethStage[t] = "FINAL")
        /\ (ethStage[t] = "FINAL") => (escrowStage[t] /= "REFUNDED")
        /\ (escrowStage[t] = "PAID" /\ preCommitRevoked[t]) =>
            (issuerDecision[t] = "COMMIT_AUTH" /\ decisionEpoch[t] > orderEpoch[t])
        /\ (escrowStage[t] \in {"PAID", "REFUNDED"}) => orderPlaced[t]

\* Unconditional Liveness via Bounded Hold-Timeout Recovery:
\* Holds WITHOUT any fairness assumption on IssuerResolveHoldAbort or absence of IssuerBecomesSilent!
LivenessTimeoutRecovery ==
    \A t \in TradeSet :
        (escrowStage[t] \in {"HELD_FINAL", "ESCALATED"}) ~> (escrowStage[t] \in {"PAID", "REFUNDED"})

LivenessSpecTimeout ==
    /\ Spec
    /\ \A t \in TradeSet :
        /\ WF_vars(EthFinalizeCommit(t))
        /\ WF_vars(NormalPaySeller(t))
        /\ WF_vars(NormalRefundBuyer(t))
        /\ WF_vars(EscalateHoldTimeout(t))
        /\ WF_vars(EthCancelEscalatedOrder(t))
        /\ WF_vars(CustodianRecoverPaid(t))
        /\ WF_vars(CustodianRecoverRefund(t))

=============================================================================
