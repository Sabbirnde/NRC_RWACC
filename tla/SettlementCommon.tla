-------------------------- MODULE SettlementCommon --------------------------
(*
  Shared state vocabulary and formal safety/liveness predicates (S1-S5, L1)
  for Cross-Chain Settlement of Tokenized Real-World Assets:
    - Asset Ledger: Ethereum tokenized fund share + issuer authority registry
    - Escrow Ledger: Polygon PoS USDC escrow + On-chain receipt (PAID / REFUNDED)
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxEpoch,   \* Bound on monotonic authority epoch (e.g. 3)
    MaxReorgs   \* Bound on Ethereum unfinalized chain reorganizations (e.g. 1)

VARIABLES
    orderPlaced,          \* TRUE once buyer/seller order is registered
    orderEpoch,           \* Authority epoch when order was created (0 if none)
    orderApproved,        \* Order-time eligibility snapshot (Policy A artifact)
    buyerEligible,        \* Current issuer KYC/eligibility status of buyer
    authorityEpoch,       \* Monotonic issuer authority epoch
    preCommitRevoked,     \* TRUE if issuer revoked eligibility before canonical share commit
    issuerDecision,       \* "NONE" | "COMMIT_AUTH" | "ABORT_FINAL" | "HOLD"
    decisionEpoch,        \* Authority epoch of issuerDecision
    decisionFinalized,    \* TRUE once issuer decision record is finalized/anchored
    ethPending,           \* TRUE if Ethereum share transfer is proposed in unfinalized block
    ethFinalized,         \* TRUE if Ethereum share transfer reached finalityDepth
    commitEpoch,          \* Authority epoch attached to proposed/finalized Ethereum share commit
    shareOwner,           \* "SELLER" | "BUYER" (canonical finalized share owner)
    reorgsUsed,           \* Number of Ethereum reorgs occurred so far
    escrowState,          \* "UNFUNDED" | "HELD" | "PAID" | "REFUNDED"
    escrowFinalized,      \* TRUE once Polygon PoS USDC funding reached finalityDepth
    paidCount,            \* Exact count of USDC payouts executed (must be <= 1)
    refundCount,          \* Exact count of USDC refunds executed (must be <= 1)
    receiptIssued,        \* "NONE" | "PAID" | "REFUNDED"
    msgs,                 \* Network message bag (allows duplicates, delays, out-of-order)
    verifiedCommitEpoch,  \* Evidence verifier output: verified finalized commit epoch (0 if none)
    verifiedAbortEpoch,   \* Evidence verifier output: verified finalized abort epoch (0 if none)
    holdReviewLogged      \* TRUE if Settlement Guard placed unresolved trade in Hold/Review

vars == <<
    orderPlaced, orderEpoch, orderApproved, buyerEligible, authorityEpoch,
    preCommitRevoked, issuerDecision, decisionEpoch, decisionFinalized,
    ethPending, ethFinalized, commitEpoch, shareOwner, reorgsUsed,
    escrowState, escrowFinalized, paidCount, refundCount, receiptIssued,
    msgs, verifiedCommitEpoch, verifiedAbortEpoch, holdReviewLogged
>>

TypeOK ==
    /\ orderPlaced \in BOOLEAN
    /\ orderEpoch \in 0..MaxEpoch
    /\ orderApproved \in BOOLEAN
    /\ buyerEligible \in BOOLEAN
    /\ authorityEpoch \in 1..MaxEpoch
    /\ preCommitRevoked \in BOOLEAN
    /\ issuerDecision \in {"NONE", "COMMIT_AUTH", "ABORT_FINAL", "HOLD"}
    /\ decisionEpoch \in 0..MaxEpoch
    /\ decisionFinalized \in BOOLEAN
    /\ ethPending \in BOOLEAN
    /\ ethFinalized \in BOOLEAN
    /\ commitEpoch \in 0..MaxEpoch
    /\ shareOwner \in {"SELLER", "BUYER"}
    /\ reorgsUsed \in 0..MaxReorgs
    /\ escrowState \in {"UNFUNDED", "HELD", "PAID", "REFUNDED"}
    /\ escrowFinalized \in BOOLEAN
    /\ paidCount \in 0..2
    /\ refundCount \in 0..2
    /\ receiptIssued \in {"NONE", "PAID", "REFUNDED"}
    /\ verifiedCommitEpoch \in 0..MaxEpoch
    /\ verifiedAbortEpoch \in 0..MaxEpoch
    /\ holdReviewLogged \in BOOLEAN

InitCommon ==
    /\ orderPlaced = FALSE
    /\ orderEpoch = 0
    /\ orderApproved = FALSE
    /\ buyerEligible = TRUE
    /\ authorityEpoch = 1
    /\ preCommitRevoked = FALSE
    /\ issuerDecision = "NONE"
    /\ decisionEpoch = 0
    /\ decisionFinalized = FALSE
    /\ ethPending = FALSE
    /\ ethFinalized = FALSE
    /\ commitEpoch = 0
    /\ shareOwner = "SELLER"
    /\ reorgsUsed = 0
    /\ escrowState = "UNFUNDED"
    /\ escrowFinalized = FALSE
    /\ paidCount = 0
    /\ refundCount = 0
    /\ receiptIssued = "NONE"
    /\ msgs = {}
    /\ verifiedCommitEpoch = 0
    /\ verifiedAbortEpoch = 0
    /\ holdReviewLogged = FALSE

-----------------------------------------------------------------------------
(* Formal Safety Properties S1-S5 *)

\* S1: No double payments, no double refunds, mutual exclusion of PAID & REFUNDED
S1_MutualExclusionAndConservation ==
    /\ paidCount <= 1
    /\ refundCount <= 1
    /\ (paidCount + refundCount) <= 1
    /\ ~(escrowState = "PAID" /\ refundCount > 0)
    /\ ~(escrowState = "REFUNDED" /\ paidCount > 0)

\* S2: Escrow never pays seller unless Ethereum share transfer is canonically finalized
S2_NoPayWithoutFinalValidCommit ==
    (escrowState = "PAID") => (ethFinalized /\ shareOwner = "BUYER")

\* S3: Escrow never refunds buyer after share ownership canonically transferred on Ethereum
S3_NoRefundAfterOwnershipTransfer ==
    (shareOwner = "BUYER" \/ ethFinalized) => (escrowState /= "REFUNDED")

\* S4: Issuer authorization compliance:
\* If buyer eligibility was revoked before canonical share commit, seller payout requires
\* an explicit finalized COMMIT_AUTH override at a strictly newer epoch than the revocation.
S4_IssuerAuthorizationCompliance ==
    (escrowState = "PAID" /\ preCommitRevoked) =>
        (issuerDecision = "COMMIT_AUTH" /\ decisionFinalized /\ decisionEpoch > orderEpoch)

\* S5: Evidence integrity & replay/reorg safety:
\* Terminal escrow outcome matches receipt, requires finalized Polygon funding,
\* and cannot act on rolled-back/unfinalized commits.
S5_EvidenceIntegrityAndReplaySafety ==
    /\ (escrowState = "PAID") => (escrowFinalized /\ receiptIssued = "PAID")
    /\ (escrowState = "REFUNDED") => (escrowFinalized /\ receiptIssued = "REFUNDED")
    /\ (escrowState \in {"PAID", "REFUNDED"}) => orderPlaced

SafetyInvariant ==
    /\ TypeOK
    /\ S1_MutualExclusionAndConservation
    /\ S2_NoPayWithoutFinalValidCommit
    /\ S3_NoRefundAfterOwnershipTransfer
    /\ S4_IssuerAuthorizationCompliance
    /\ S5_EvidenceIntegrityAndReplaySafety

-----------------------------------------------------------------------------
(* Conditional Liveness L1: Every funded escrow eventually settles to PAID or REFUNDED *)

L1_ConditionalLiveness ==
    (escrowState = "HELD") ~> (escrowState \in {"PAID", "REFUNDED"})

=============================================================================
