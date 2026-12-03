------------------------- MODULE PolicyC_CodeRefinement -------------------------
(*
  Formal TLA+ `INSTANCE` Code-to-Spec Refinement Proof (RQ1 Gap #5):
  Models the concrete dual-chain Solidity + TypeScript Runtime state machine:
    - Ethereum: IssuerAuthorityRegistry.sol (orderAuthorizations, tradeDecisions, isEligible, isFrozen, authorityEpoch)
                + TokenizedFundShare.sol (tradeCommits, shareCommitBlock, executeTradeTransfer)
    - Polygon PoS: CrossChainSettlementEscrow.sol (EscrowState enum 0..3, fundedBlock, receipts, _settlePay, _settleRefund)
    - TypeScript Runtime: FinalityEventMonitor (Conf(head, blk) >= K_ETH / K_POL)
                          + EvidenceVerifier + SettlementGuard (evaluateDecisionWithRules)

  Formally instantiates the design-time specification `PolicyC_VersionedEpoch`
  via the explicit abstraction mapping `Abs` and verifies via TLC:
      THEOREM SpecImpl => Abs!Spec        (Lamport Implements refinement mapping)
  i.e., every concrete contract/monitor/guard step either simulates an atomic step
  of `PolicyC_VersionedEpoch!Next` or stutters cleanly (`K_ETH = 3, K_POL = 3`),
  and preserves `Abs!SafetyInvariant` (S1-S5) + concrete EVM storage invariants.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxEpoch,       \* e.g. 3
    MaxReorgs,      \* e.g. 1
    K_ETH,          \* e.g. 3 (matches config/settlement-config.json)
    K_POL,          \* e.g. 3 (matches config/settlement-config.json)
    MaxEthBlocks,   \* e.g. 12
    MaxPolBlocks    \* e.g. 10

VARIABLES
    \* IssuerAuthorityRegistry.sol concrete state
    regAuthorityEpoch,      \* uint256 authorityEpoch
    regBuyerEligible,       \* isEligible[buyer]
    regBuyerFrozen,         \* isFrozen[buyer]
    regSellerFrozen,        \* isFrozen[seller]
    regOrderExists,         \* orderAuthorizations[t].exists
    regOrderEpoch,          \* orderAuthorizations[t].orderEpoch
    regEligibleAtOrder,     \* orderAuthorizations[t].eligibleAtOrder
    regDecisionExists,      \* tradeDecisions[t].exists
    regDecisionCode,        \* 0=HOLD_REVIEW, 1=COMMIT_AUTHORIZED, 2=ABORT_FINAL
    regDecisionEpoch,       \* tradeDecisions[t].authorityEpoch
    regPreCommitRevoked,    \* audit trace bit tracking pre-commit revocation/freeze
    decFinalized,           \* L1 block containing tradeDecision confirmed >= K_ETH (or order-time)

    \* TokenizedFundShare.sol concrete state + L1 head
    ethHead,                \* Ethereum canonical head block
    shareCommitted,         \* tradeCommits[t].committed
    shareCommitEpoch,       \* tradeCommits[t].commitEpoch
    shareCommitBlock,       \* tradeCommits[t].blockNumber (0 if uncommitted)

    \* CrossChainSettlementEscrow.sol concrete state + Polygon head
    polHead,                \* Polygon PoS canonical head block
    escrowStateCode,        \* 0=UNFUNDED, 1=HELD, 2=PAID, 3=REFUNDED
    escrowFundedBlock,      \* escrows[t].fundedBlock (0 if UNFUNDED)
    receiptExists,          \* receipts[t].exists
    receiptOutcome,         \* 0=NONE, 1=RECEIPT_PAID, 2=RECEIPT_REFUNDED

    \* Runtime FinalityEventMonitor + EvidenceVerifier + SettlementGuard state
    reorgCounter,           \* count of unfinalized L1 fork rollbacks
    relayedEventBag,        \* FinalityEventMonitor message buffer
    verCommitEpoch,         \* EvidenceVerifier verified finalized shareCommitEpoch
    verAbortEpoch,          \* EvidenceVerifier verified finalized ABORT_FINAL epoch
    guardHoldLogged         \* AuditEvidenceStore HOLD_REVIEW logged

varsImpl == <<
    regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
    regOrderExists, regOrderEpoch, regEligibleAtOrder,
    regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
    ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
    polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
    reorgCounter, relayedEventBag, verCommitEpoch, verAbortEpoch, guardHoldLogged
>>

\* Exact formula from packages/runtime/src/monitor/FinalityEventMonitor.ts lines 75-77
Conf(head, blk) == IF blk = 0 \/ head < blk THEN 0 ELSE (head - blk) + 1

AbsEthPending == shareCommitted /\ (Conf(ethHead, shareCommitBlock) < K_ETH)
AbsEthFinalized == shareCommitted /\ (Conf(ethHead, shareCommitBlock) >= K_ETH)
AbsShareOwner == IF AbsEthFinalized THEN "BUYER" ELSE "SELLER"
AbsActorsCompliant == regBuyerEligible /\ ~regBuyerFrozen /\ ~regSellerFrozen

AbsDecisionStr ==
    IF ~regDecisionExists THEN "NONE"
    ELSE IF regDecisionCode = 1 THEN "COMMIT_AUTH"
    ELSE IF regDecisionCode = 2 THEN "ABORT_FINAL"
    ELSE "HOLD"

AbsEscrowStr ==
    IF escrowStateCode = 0 THEN "UNFUNDED"
    ELSE IF escrowStateCode = 1 THEN "HELD"
    ELSE IF escrowStateCode = 2 THEN "PAID"
    ELSE "REFUNDED"

AbsEscrowFinalized ==
    escrowStateCode /= 0 /\ escrowFundedBlock > 0 /\ Conf(polHead, escrowFundedBlock) >= K_POL

AbsPaidCount == IF receiptExists /\ receiptOutcome = 1 THEN 1 ELSE 0
AbsRefundCount == IF receiptExists /\ receiptOutcome = 2 THEN 1 ELSE 0
AbsReceiptStr ==
    IF ~receiptExists THEN "NONE"
    ELSE IF receiptOutcome = 1 THEN "PAID"
    ELSE "REFUNDED"

\* ---------------------------------------------------------------------------
\* Lamport Formal Refinement Mapping (`Implements` PolicyC_VersionedEpoch)
\* ---------------------------------------------------------------------------
Abs == INSTANCE PolicyC_VersionedEpoch WITH
    MaxEpoch            <- MaxEpoch,
    MaxReorgs           <- MaxReorgs,
    orderPlaced         <- regOrderExists,
    orderEpoch          <- regOrderEpoch,
    orderApproved       <- regEligibleAtOrder,
    buyerEligible       <- AbsActorsCompliant,
    authorityEpoch      <- regAuthorityEpoch,
    preCommitRevoked    <- regPreCommitRevoked,
    issuerDecision      <- AbsDecisionStr,
    decisionEpoch       <- regDecisionEpoch,
    decisionFinalized   <- decFinalized,
    ethPending          <- AbsEthPending,
    ethFinalized        <- AbsEthFinalized,
    commitEpoch         <- IF shareCommitted THEN shareCommitEpoch ELSE 0,
    shareOwner          <- AbsShareOwner,
    reorgsUsed          <- reorgCounter,
    escrowState         <- AbsEscrowStr,
    escrowFinalized     <- AbsEscrowFinalized,
    paidCount           <- AbsPaidCount,
    refundCount         <- AbsRefundCount,
    receiptIssued       <- AbsReceiptStr,
    msgs                <- relayedEventBag,
    verifiedCommitEpoch <- verCommitEpoch,
    verifiedAbortEpoch  <- verAbortEpoch,
    holdReviewLogged    <- guardHoldLogged

TypeOKImpl ==
    /\ regAuthorityEpoch \in 1..MaxEpoch
    /\ regBuyerEligible \in BOOLEAN
    /\ regBuyerFrozen \in BOOLEAN
    /\ regSellerFrozen \in BOOLEAN
    /\ regOrderExists \in BOOLEAN
    /\ regOrderEpoch \in 0..MaxEpoch
    /\ regEligibleAtOrder \in BOOLEAN
    /\ regDecisionExists \in BOOLEAN
    /\ regDecisionCode \in 0..2
    /\ regDecisionEpoch \in 0..MaxEpoch
    /\ regPreCommitRevoked \in BOOLEAN
    /\ decFinalized \in BOOLEAN
    /\ ethHead \in 1..MaxEthBlocks
    /\ shareCommitted \in BOOLEAN
    /\ shareCommitEpoch \in 0..MaxEpoch
    /\ shareCommitBlock \in 0..MaxEthBlocks
    /\ polHead \in 1..MaxPolBlocks
    /\ escrowStateCode \in 0..3
    /\ escrowFundedBlock \in 0..MaxPolBlocks
    /\ receiptExists \in BOOLEAN
    /\ receiptOutcome \in 0..2
    /\ reorgCounter \in 0..MaxReorgs
    /\ verCommitEpoch \in 0..MaxEpoch
    /\ verAbortEpoch \in 0..MaxEpoch
    /\ guardHoldLogged \in BOOLEAN

InitImpl ==
    /\ regAuthorityEpoch = 1
    /\ regBuyerEligible = TRUE
    /\ regBuyerFrozen = FALSE
    /\ regSellerFrozen = FALSE
    /\ regOrderExists = FALSE
    /\ regOrderEpoch = 0
    /\ regEligibleAtOrder = FALSE
    /\ regDecisionExists = FALSE
    /\ regDecisionCode = 0
    /\ regDecisionEpoch = 0
    /\ regPreCommitRevoked = FALSE
    /\ decFinalized = FALSE
    /\ ethHead = 1
    /\ shareCommitted = FALSE
    /\ shareCommitEpoch = 0
    /\ shareCommitBlock = 0
    /\ polHead = 1
    /\ escrowStateCode = 0
    /\ escrowFundedBlock = 0
    /\ receiptExists = FALSE
    /\ receiptOutcome = 0
    /\ reorgCounter = 0
    /\ relayedEventBag = {}
    /\ verCommitEpoch = 0
    /\ verAbortEpoch = 0
    /\ guardHoldLogged = FALSE

\* 1. IssuerAuthorityRegistry.authorizeOrder(..., POLICY_C_VERSIONED_EPOCH)
SolAuthorizeOrder ==
    /\ ~regOrderExists
    /\ AbsActorsCompliant
    /\ regOrderExists' = TRUE
    /\ regOrderEpoch' = regAuthorityEpoch
    /\ regEligibleAtOrder' = TRUE
    /\ regDecisionExists' = TRUE
    /\ regDecisionCode' = 1
    /\ regDecisionEpoch' = regAuthorityEpoch
    /\ decFinalized' = TRUE
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "ORDER_AUTH", epoch |-> regAuthorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regPreCommitRevoked, ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 2. CrossChainSettlementEscrow.fundEscrow(...) at Polygon block polHead + 1
SolFundEscrow ==
    /\ regOrderExists
    /\ escrowStateCode = 0
    /\ polHead < MaxPolBlocks
    /\ polHead' = polHead + 1
    /\ escrowStateCode' = 1
    /\ escrowFundedBlock' = polHead + 1
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   receiptExists, receiptOutcome, reorgCounter, relayedEventBag,
                   verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 3. Polygon PoS block production advancing confirmations toward K_POL
PolMineConfBlock ==
    /\ escrowStateCode = 1
    /\ ~AbsEscrowFinalized
    /\ polHead < MaxPolBlocks
    /\ polHead' = polHead + 1
    /\ IF Conf(polHead + 1, escrowFundedBlock) >= K_POL
       THEN relayedEventBag' = relayedEventBag \cup {[kind |-> "ESCROW_FUNDED_FINAL", epoch |-> regOrderEpoch, dup |-> FALSE]}
       ELSE UNCHANGED relayedEventBag
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 4. IssuerAuthorityRegistry.setEligibility(buyer, false) or setAccountFrozen(seller, true) + recordTradeDecision(HOLD_REVIEW)
SolRevokeBuyerOrFreezeSeller ==
    /\ regOrderExists
    /\ AbsActorsCompliant
    /\ regAuthorityEpoch < MaxEpoch
    /\ \/ /\ regBuyerEligible' = FALSE
          /\ UNCHANGED regSellerFrozen
       \/ /\ regSellerFrozen' = TRUE
          /\ UNCHANGED regBuyerEligible
    /\ regAuthorityEpoch' = regAuthorityEpoch + 1
    /\ IF ~shareCommitted
       THEN /\ regPreCommitRevoked' = TRUE
            /\ regDecisionCode' = 0
            /\ regDecisionEpoch' = regAuthorityEpoch + 1
            /\ decFinalized' = FALSE
            /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "ISSUER_HOLD", epoch |-> regAuthorityEpoch + 1, dup |-> FALSE]}
       ELSE IF AbsEthPending
            THEN /\ UNCHANGED regPreCommitRevoked
                 /\ regDecisionCode' = 0
                 /\ regDecisionEpoch' = regAuthorityEpoch + 1
                 /\ decFinalized' = FALSE
                 /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "ISSUER_HOLD", epoch |-> regAuthorityEpoch + 1, dup |-> FALSE]}
            ELSE /\ UNCHANGED <<regPreCommitRevoked, regDecisionCode, regDecisionEpoch, decFinalized>>
                 /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "PROSPECTIVE_REVOKE", epoch |-> regAuthorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<regBuyerFrozen, regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 5. IssuerAuthorityRegistry.recordTradeDecision(tradeId, DECISION_ABORT_FINAL)
SolRecordAbortDecision ==
    /\ regOrderExists
    /\ ~shareCommitted
    /\ ~AbsActorsCompliant
    /\ regDecisionExists /\ regDecisionCode \in {0, 1}
    /\ ~(regDecisionCode = 2 /\ decFinalized)
    /\ regPreCommitRevoked' = TRUE
    /\ regDecisionCode' = 2
    /\ regDecisionEpoch' = regAuthorityEpoch
    /\ decFinalized' = TRUE
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "ABORT_FINAL", epoch |-> regAuthorityEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder, regDecisionExists,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 6. Issuer restores compliance & records COMMIT_AUTHORIZED override at higher epoch
SolRecordCommitOverride ==
    /\ regOrderExists
    /\ ~shareCommitted
    /\ regDecisionExists /\ regDecisionCode = 0
    /\ regAuthorityEpoch < MaxEpoch
    /\ regBuyerEligible' = TRUE
    /\ regBuyerFrozen' = FALSE
    /\ regSellerFrozen' = FALSE
    /\ regAuthorityEpoch' = regAuthorityEpoch + 1
    /\ regDecisionCode' = 1
    /\ regDecisionEpoch' = regAuthorityEpoch + 1
    /\ decFinalized' = TRUE
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "COMMIT_AUTH_OVERRIDE", epoch |-> regAuthorityEpoch + 1, dup |-> FALSE]}
    /\ UNCHANGED <<regOrderExists, regOrderEpoch, regEligibleAtOrder, regDecisionExists,
                   regPreCommitRevoked, ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 7. TokenizedFundShare.executeTradeTransfer(tradeId) [Policy C requires live compliance + COMMIT_AUTHORIZED + epoch >= orderEpoch]
SolExecuteTradeTransfer ==
    /\ regOrderExists
    /\ escrowStateCode = 1
    /\ ~shareCommitted
    /\ AbsActorsCompliant
    /\ regDecisionExists
    /\ regDecisionCode = 1
    /\ decFinalized
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ shareCommitted' = TRUE
    /\ shareCommitBlock' = ethHead + 1
    /\ shareCommitEpoch' = regDecisionEpoch
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> regDecisionEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 8. Ethereum consensus reorganization drops unfinalized TokenizedFundShare commit block (Conf < K_ETH)
EthReorgUnfinalized ==
    /\ AbsEthPending
    /\ reorgCounter < MaxReorgs
    /\ reorgCounter' = reorgCounter + 1
    /\ ethHead' = shareCommitBlock - 1
    /\ shareCommitted' = FALSE
    /\ shareCommitBlock' = 0
    /\ shareCommitEpoch' = 0
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   relayedEventBag, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 9. Ethereum block production advancing confirmations toward K_ETH
EthMineConfBlock ==
    /\ AbsEthPending
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ IF Conf(ethHead + 1, shareCommitBlock) >= K_ETH
       THEN relayedEventBag' = relayedEventBag \cup {[kind |-> "ETH_COMMIT_FINAL", epoch |-> shareCommitEpoch, dup |-> FALSE]}
       ELSE UNCHANGED relayedEventBag
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 10. Adversarial network duplicate delivery
NetworkDuplicateEvent ==
    /\ regOrderExists
    /\ \E m \in relayedEventBag :
        /\ ~m.dup
        /\ relayedEventBag' = relayedEventBag \cup {[kind |-> m.kind, epoch |-> m.epoch, dup |-> TRUE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 11. Runtime EvidenceVerifier verifies finalized ShareTransferred commit
VerifierVerifyCommit ==
    /\ verCommitEpoch = 0
    /\ AbsEthFinalized
    /\ \E m \in relayedEventBag :
        /\ m.kind = "ETH_COMMIT_FINAL"
        /\ m.epoch = shareCommitEpoch
        /\ m.epoch >= regOrderEpoch
        /\ verCommitEpoch' = m.epoch
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, relayedEventBag, verAbortEpoch, guardHoldLogged>>

\* 12. Runtime EvidenceVerifier verifies finalized ABORT_FINAL exclusion
VerifierVerifyAbort ==
    /\ verAbortEpoch = 0
    /\ ~shareCommitted
    /\ AbsShareOwner = "SELLER"
    /\ \E m \in relayedEventBag :
        /\ m.kind = "ABORT_FINAL"
        /\ decFinalized
        /\ m.epoch = regDecisionEpoch
        /\ m.epoch >= regOrderEpoch
        /\ verAbortEpoch' = m.epoch
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, relayedEventBag, verCommitEpoch, guardHoldLogged>>

\* 13. SettlementGuard.evaluate(...) logs HOLD_REVIEW
GuardLogHold ==
    /\ escrowStateCode = 1
    /\ verCommitEpoch = 0
    /\ verAbortEpoch = 0
    /\ ~guardHoldLogged
    /\ guardHoldLogged' = TRUE
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowStateCode, escrowFundedBlock, receiptExists, receiptOutcome,
                   reorgCounter, relayedEventBag, verCommitEpoch, verAbortEpoch>>

\* 14. CrossChainSettlementEscrow.paySeller* -> _settlePay (enforces on-chain K_ETH + K_POL lag)
SolEscrowPaySeller ==
    /\ escrowStateCode = 1
    /\ AbsEscrowFinalized
    /\ AbsEthFinalized
    /\ verCommitEpoch >= regOrderEpoch
    /\ verCommitEpoch > 0
    /\ verAbortEpoch = 0
    /\ ~receiptExists
    /\ escrowStateCode' = 2
    /\ receiptExists' = TRUE
    /\ receiptOutcome' = 1
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "RECEIPT_PAID", epoch |-> verCommitEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowFundedBlock, reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

\* 15. CrossChainSettlementEscrow.refundBuyer* -> _settleRefund
SolEscrowRefundBuyer ==
    /\ escrowStateCode = 1
    /\ AbsEscrowFinalized
    /\ verAbortEpoch >= regOrderEpoch
    /\ verAbortEpoch > 0
    /\ verCommitEpoch = 0
    /\ ~shareCommitted
    /\ AbsShareOwner = "SELLER"
    /\ ~receiptExists
    /\ escrowStateCode' = 3
    /\ receiptExists' = TRUE
    /\ receiptOutcome' = 2
    /\ relayedEventBag' = relayedEventBag \cup {[kind |-> "RECEIPT_REFUNDED", epoch |-> verAbortEpoch, dup |-> FALSE]}
    /\ UNCHANGED <<regAuthorityEpoch, regBuyerEligible, regBuyerFrozen, regSellerFrozen,
                   regOrderExists, regOrderEpoch, regEligibleAtOrder,
                   regDecisionExists, regDecisionCode, regDecisionEpoch, regPreCommitRevoked, decFinalized,
                   ethHead, shareCommitted, shareCommitEpoch, shareCommitBlock,
                   polHead, escrowFundedBlock, reorgCounter, verCommitEpoch, verAbortEpoch, guardHoldLogged>>

TerminalStutterImpl ==
    /\ escrowStateCode \in {2, 3}
    /\ UNCHANGED varsImpl

NextImpl ==
    \/ TerminalStutterImpl
    \/ SolAuthorizeOrder
    \/ SolFundEscrow
    \/ PolMineConfBlock
    \/ SolRevokeBuyerOrFreezeSeller
    \/ SolRecordAbortDecision
    \/ SolRecordCommitOverride
    \/ SolExecuteTradeTransfer
    \/ EthReorgUnfinalized
    \/ EthMineConfBlock
    \/ NetworkDuplicateEvent
    \/ VerifierVerifyCommit
    \/ VerifierVerifyAbort
    \/ GuardLogHold
    \/ SolEscrowPaySeller
    \/ SolEscrowRefundBuyer

SpecImpl == InitImpl /\ [][NextImpl]_varsImpl

\* Concrete implementation-level invariant + abstract SafetyInvariant refinement obligation
RefinementSafetyInvariant ==
    /\ TypeOKImpl
    /\ Abs!SafetyInvariant
    /\ (receiptExists => escrowStateCode \in {2, 3})
    /\ (escrowStateCode = 2 => (receiptExists /\ receiptOutcome = 1 /\ shareCommitted /\ Conf(ethHead, shareCommitBlock) >= K_ETH))
    /\ (escrowStateCode = 3 => (receiptExists /\ receiptOutcome = 2 /\ ~shareCommitted))

\* Abstract action formula checked by TLC as Lamport Implements refinement obligation:
\* Every initial concrete state satisfies Abs!InitCommon, and every concrete step
\* either updates Abstract vars legally according to PolicyC_VersionedEpoch!Next or stutters!
AbsRefinementSpec == Abs!Spec

=============================================================================
