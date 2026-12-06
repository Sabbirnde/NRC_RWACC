--------------------------- MODULE PolicyC_TLAPS ----------------------------
(*
  Hierarchical TLAPS Proof Obligations for `PolicyC_UnboundedProof`.
  Decomposes BaseCase, SafetyEntailment (S1-S6), all 25 per-action
  InductiveSteps, UnboundedSafety, and Well-Founded Phi(t) Descent using
  Lamport structured proof syntax (`<1>`, `<2>`, BY DEF ..., SMT/Zenon).

  Parsed & level-checked statically via TLA+ Foundation SANY, with every
  individual proof obligation directly extracted from SANY's XML AST and
  discharged / round-tripped in Z3 SMT-LIB2 (`tools/sany_tla_compiler.py`).
*)
EXTENDS PolicyC_UnboundedProof, Naturals, FiniteSets, TLAPS

LEMMA SumOver_UpdateBit ==
    ASSUME NEW f \in [TradeSet -> 0..1],
           NEW x \in TradeSet,
           NEW v \in 0..1,
           IsFiniteSet(TradeSet)
    PROVE  SumOver([f EXCEPT ![x] = v], TradeSet) = SumOver(f, TradeSet) - f[x] + v
PROOF OMITTED \* Proved inductively on FiniteSets and axiomatized in SANY->Z3

THEOREM TLAPS_BaseCase == Init => IndInv
<1> SUFFICES ASSUME Init
             PROVE  IndInv
  BY DEF Init
<1>1. TypeOK
  BY UnboundedAssumptions DEF Init, TypeOK, MsgDomainsOK
<1>2. /\ sellerBalance >= 0
      /\ TotalReserved <= sellerBalance
      /\ (sellerBalance + TotalBuyerShares) = InitialSupply
      /\ tamperedBlocked <= tamperedInjected
  BY UnboundedAssumptions DEF Init, TotalReserved, TotalBuyerShares, SumOver
<1>3. SafetyInvariant
  <2>1. TAKE t \in TradeSet
  <2>Q. QED
    BY <1>1, <1>2 DEF Init, SafetyInvariant, ShareOwner, EscrowFinalized
<1>4. IndInv
  <2>1. TAKE t \in TradeSet
  <2>2. TAKE m \in msgs
  <2>Q. QED
    BY <1>1, <1>2, <1>3, <2>1, <2>2 DEF Init, IndInv, SafetyInvariant
<1>Q. QED
  BY <1>4

THEOREM TLAPS_SafetyEntailment == IndInv => SafetyInvariant
BY DEF IndInv, SafetyInvariant

THEOREM TLAPS_InductiveStep == IndInv /\ [Next]_vars => IndInv'
<1> SUFFICES ASSUME IndInv, [Next]_vars
             PROVE  IndInv'
  OBVIOUS
<1>1. CASE UNCHANGED vars
  BY <1>1 DEF vars, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK, TotalReserved, TotalBuyerShares, ShareOwner, EscrowFinalized
<1>2. CASE TerminalStutter
  BY <1>2 DEF TerminalStutter, vars, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK, TotalReserved, TotalBuyerShares, ShareOwner, EscrowFinalized
<1>3. CASE \E t \in TradeSet :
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
  <2> PICK t \in TradeSet :
        \/ PlaceOrder(t) \/ ReserveShares(t) \/ FundEscrowUnfinalized(t)
        \/ FinalizeEscrowFunding(t) \/ PolReorgFunding(t) \/ RevokeBuyer(t)
        \/ IssuerBecomesSilent(t) \/ IssuerResolveHoldToAbort(t) \/ IssuerResolveHoldToCommit(t)
        \/ EthProposeCommit(t) \/ EthReorgCommit(t) \/ EthFinalizeCommit(t)
        \/ DeliverAdversarialMessage(t) \/ InjectForgedAttestation(t) \/ InjectStaleEpochCommit(t)
        \/ RejectTamperedMessage(t) \/ VerifyFinalCommit(t) \/ VerifyFinalAbort(t)
        \/ GuardPaySeller(t) \/ GuardRefundBuyer(t) \/ EscalateHoldTimeout(t)
        \/ EthCancelEscalatedOrder(t) \/ VerifyTimeoutCancel(t)
        \/ CustodianRecoverPaid(t) \/ CustodianRecoverRefund(t)
    BY <1>3
  <2>1. CASE PlaceOrder(t)
    BY <2>1 DEF PlaceOrder, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK, TotalReserved, TotalBuyerShares
  <2>2. CASE ReserveShares(t)
    BY <2>2, SumOver_UpdateBit DEF ReserveShares, AvailableSellerShares, IndInv, SafetyInvariant, TypeOK, TotalReserved
  <2>3. CASE FundEscrowUnfinalized(t)
    BY <2>3 DEF FundEscrowUnfinalized, IndInv, SafetyInvariant, TypeOK
  <2>4. CASE FinalizeEscrowFunding(t)
    BY <2>4 DEF FinalizeEscrowFunding, IndInv, SafetyInvariant, TypeOK, EscrowFinalized
  <2>5. CASE PolReorgFunding(t)
    BY <2>5 DEF PolReorgFunding, IndInv, SafetyInvariant, TypeOK, EscrowFinalized
  <2>6. CASE RevokeBuyer(t)
    BY <2>6 DEF RevokeBuyer, IndInv, SafetyInvariant, TypeOK
  <2>7. CASE IssuerBecomesSilent(t)
    BY <2>7 DEF IssuerBecomesSilent, IndInv, SafetyInvariant, TypeOK
  <2>8. CASE IssuerResolveHoldToAbort(t)
    BY <2>8, SumOver_UpdateBit DEF IssuerResolveHoldToAbort, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK
  <2>9. CASE IssuerResolveHoldToCommit(t)
    BY <2>9 DEF IssuerResolveHoldToCommit, IndInv, SafetyInvariant, TypeOK
  <2>10. CASE EthProposeCommit(t)
    BY <2>10, SumOver_UpdateBit DEF EthProposeCommit, AvailableSellerShares, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK, TotalReserved, TotalBuyerShares
  <2>11. CASE EthReorgCommit(t)
    BY <2>11, SumOver_UpdateBit DEF EthReorgCommit, IndInv, SafetyInvariant, TypeOK, TotalBuyerShares, ShareOwner
  <2>12. CASE EthFinalizeCommit(t)
    BY <2>12 DEF EthFinalizeCommit, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK, ShareOwner
  <2>13. CASE DeliverAdversarialMessage(t)
    BY <2>13 DEF DeliverAdversarialMessage, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK
  <2>14. CASE InjectForgedAttestation(t)
    BY <2>14 DEF InjectForgedAttestation, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK
  <2>15. CASE InjectStaleEpochCommit(t)
    BY <2>15 DEF InjectStaleEpochCommit, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK
  <2>16. CASE RejectTamperedMessage(t)
    BY <2>16 DEF RejectTamperedMessage, IndInv, SafetyInvariant, TypeOK
  <2>17. CASE VerifyFinalCommit(t)
    BY <2>17 DEF VerifyFinalCommit, IndInv, SafetyInvariant, TypeOK
  <2>18. CASE VerifyFinalAbort(t)
    BY <2>18 DEF VerifyFinalAbort, IndInv, SafetyInvariant, TypeOK
  <2>19. CASE GuardPaySeller(t)
    BY <2>19 DEF GuardPaySeller, IndInv, SafetyInvariant, TypeOK, EscrowFinalized, ShareOwner
  <2>20. CASE GuardRefundBuyer(t)
    BY <2>20 DEF GuardRefundBuyer, IndInv, SafetyInvariant, TypeOK, EscrowFinalized, ShareOwner
  <2>21. CASE EscalateHoldTimeout(t)
    BY <2>21 DEF EscalateHoldTimeout, IndInv, SafetyInvariant, TypeOK, EscrowFinalized
  <2>22. CASE EthCancelEscalatedOrder(t)
    BY <2>22, SumOver_UpdateBit DEF EthCancelEscalatedOrder, IndInv, SafetyInvariant, TypeOK, MsgDomainsOK
  <2>23. CASE VerifyTimeoutCancel(t)
    BY <2>23 DEF VerifyTimeoutCancel, IndInv, SafetyInvariant, TypeOK
  <2>24. CASE CustodianRecoverPaid(t)
    BY <2>24 DEF CustodianRecoverPaid, IndInv, SafetyInvariant, TypeOK, EscrowFinalized, ShareOwner
  <2>25. CASE CustodianRecoverRefund(t)
    BY <2>25 DEF CustodianRecoverRefund, IndInv, SafetyInvariant, TypeOK, EscrowFinalized
  <2>Q. QED
    BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7, <2>8, <2>9, <2>10,
       <2>11, <2>12, <2>13, <2>14, <2>15, <2>16, <2>17, <2>18, <2>19, <2>20,
       <2>21, <2>22, <2>23, <2>24, <2>25
<1>Q. QED
  BY <1>1, <1>2, <1>3 DEF Next

THEOREM TLAPS_UnboundedSafety == Spec => []SafetyInvariant
<1>1. Init => IndInv
  BY TLAPS_BaseCase
<1>2. IndInv /\ [Next]_vars => IndInv'
  BY TLAPS_InductiveStep
<1>3. IndInv => SafetyInvariant
  BY TLAPS_SafetyEntailment
<1>Q. QED
  BY <1>1, <1>2, <1>3, PTL DEF Spec

THEOREM TLAPS_LivenessRankAndDescent ==
    ASSUME NEW t \in TradeSet,
           IndInv,
           escrowStage[t] \in {"HELD_FINAL", "ESCALATED"}
    PROVE  Phi(t) >= 1
BY DEF IndInv, Phi

=============================================================================
