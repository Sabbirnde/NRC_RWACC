---------------------- MODULE PolicyC_BlockAndMempoolRace ----------------------
(*
  Concrete Block-Depth Finality & L1 Mempool Transaction-Ordering Race Model (RQ1, RQ3, RQ4)
  Replaces abstract boolean finality (`ethPending` / `ethFinalized`) with explicit:
    1. Canonical chain head heights (`ethHead`, `polHead`), block inclusion heights
       (`commitBlock`, `abortBlock`, `depositBlock`, `revokeBlock`), and confirmation
       formulas matching runtime `FinalityEventMonitor.ts`:
         Conf(head, blk) == IF blk = 0 \/ head < blk THEN 0 ELSE (head - blk) + 1
    2. Concrete finality thresholds `K_ETH`, `K_POL` vs. fork reorganization depth
       `d \in 1..MaxForkDepth`:
         - When `K_ETH > MaxForkDepth /\ K_POL > MaxForkDepth`, finalized events are
           mathematically immune to any fork of depth <= MaxForkDepth (`S1`-`S5` hold).
         - When `K_ETH <= MaxForkDepth`, TLC finds the exact shallow-finality reorg
           counterexample violating `S2` / `S3` (reproducing E2/E6 leakage inside TLA+).
    3. Explicit Ethereum L1 Mempool Races (`transferInMempool`, `revokeInMempool`):
         - Already-signed `executeTradeTransfer` waits in L1 mempool while issuer's
           `setEligibility` + `HOLD_REVIEW` tx races for block inclusion.
         - If revocation wins an earlier tx slot/block, the queued transfer reverts on-chain
           (`ExecuteRevertedMempoolTransfer`) rather than committing under stale mempool state.
         - Unfinalized commits dropped by a fork re-enter the mempool and race any revocation.
*)
EXTENDS Naturals

CONSTANTS
    MaxEthBlocks,   \* Concrete Ethereum height horizon (e.g. 5)
    MaxPolBlocks,   \* Concrete Polygon PoS height horizon (e.g. 4)
    K_ETH,          \* Ethereum required confirmations (e.g. 2 safe, 1 shallow)
    K_POL,          \* Polygon PoS required confirmations (e.g. 2)
    MaxForkDepth,   \* Max consensus fork rollback depth (e.g. 1)
    MaxReorgs,      \* Max fork reorg budget across chains (e.g. 1)
    MaxEpoch        \* Monotonic authority epoch cap (e.g. 3)

VARIABLES
    ethHead,            \* 1..MaxEthBlocks
    polHead,            \* 1..MaxPolBlocks
    commitBlock,        \* 0..MaxEthBlocks (0 = not on canonical ETH chain)
    abortBlock,         \* 0..MaxEthBlocks (0 = no ABORT_FINAL mined on canonical ETH chain)
    revokeBlock,        \* 0..MaxEthBlocks (0 = no un-overridden revocation block recorded)
    depositBlock,       \* 0..MaxPolBlocks (0 = USDC deposit not on canonical Polygon chain)
    transferInMempool,  \* BOOLEAN: signed executeTradeTransfer tx queued in L1 mempool
    revokeInMempool,    \* BOOLEAN: issuer KYC revocation tx queued in L1 mempool
    transferReverted,   \* BOOLEAN: queued transfer tx executed post-revocation & reverted cleanly
    authorityEpoch,     \* 1..MaxEpoch
    orderPlaced,        \* BOOLEAN
    orderEpoch,         \* 0..MaxEpoch
    commitEpoch,        \* 0..MaxEpoch
    buyerEligible,      \* BOOLEAN
    issuerDecision,     \* {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}
    decisionEpoch,      \* 0..MaxEpoch
    preCommitRevoked,   \* BOOLEAN
    escrowState,        \* {"UNFUNDED", "HELD", "PAID", "REFUNDED"}
    paidCount,          \* 0..2
    refundCount,        \* 0..2
    reorgsUsed          \* 0..MaxReorgs

vars == <<
    ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
    transferInMempool, revokeInMempool, transferReverted,
    authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
    buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
    escrowState, paidCount, refundCount, reorgsUsed
>>

Conf(head, blk) == IF blk = 0 \/ head < blk THEN 0 ELSE (head - blk) + 1

EthCommitFinalized == commitBlock > 0 /\ Conf(ethHead, commitBlock) >= K_ETH
EthAbortFinalized == abortBlock > 0 /\ Conf(ethHead, abortBlock) >= K_ETH
PolDepositFinalized == depositBlock > 0 /\ Conf(polHead, depositBlock) >= K_POL

TypeOK ==
    /\ ethHead \in 1..MaxEthBlocks
    /\ polHead \in 1..MaxPolBlocks
    /\ commitBlock \in 0..MaxEthBlocks
    /\ abortBlock \in 0..MaxEthBlocks
    /\ revokeBlock \in 0..MaxEthBlocks
    /\ depositBlock \in 0..MaxPolBlocks
    /\ transferInMempool \in BOOLEAN
    /\ revokeInMempool \in BOOLEAN
    /\ transferReverted \in BOOLEAN
    /\ authorityEpoch \in 1..MaxEpoch
    /\ orderPlaced \in BOOLEAN
    /\ orderEpoch \in 0..MaxEpoch
    /\ commitEpoch \in 0..MaxEpoch
    /\ buyerEligible \in BOOLEAN
    /\ issuerDecision \in {"NONE", "COMMIT_AUTH", "HOLD", "ABORT_FINAL"}
    /\ decisionEpoch \in 0..MaxEpoch
    /\ preCommitRevoked \in BOOLEAN
    /\ escrowState \in {"UNFUNDED", "HELD", "PAID", "REFUNDED"}
    /\ paidCount \in 0..2
    /\ refundCount \in 0..2
    /\ reorgsUsed \in 0..MaxReorgs

Init ==
    /\ ethHead = 1
    /\ polHead = 1
    /\ commitBlock = 0
    /\ abortBlock = 0
    /\ revokeBlock = 0
    /\ depositBlock = 0
    /\ transferInMempool = FALSE
    /\ revokeInMempool = FALSE
    /\ transferReverted = FALSE
    /\ authorityEpoch = 1
    /\ orderPlaced = FALSE
    /\ orderEpoch = 0
    /\ commitEpoch = 0
    /\ buyerEligible = TRUE
    /\ issuerDecision = "NONE"
    /\ decisionEpoch = 0
    /\ preCommitRevoked = FALSE
    /\ escrowState = "UNFUNDED"
    /\ paidCount = 0
    /\ refundCount = 0
    /\ reorgsUsed = 0

PlaceOrder ==
    /\ ~orderPlaced
    /\ buyerEligible
    /\ orderPlaced' = TRUE
    /\ orderEpoch' = authorityEpoch
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, commitEpoch, buyerEligible, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Polygon PoS buyer deposits USDC into escrow block polHead + 1
MinePolDeposit ==
    /\ orderPlaced
    /\ escrowState = "UNFUNDED"
    /\ depositBlock = 0
    /\ polHead < MaxPolBlocks
    /\ polHead' = polHead + 1
    /\ depositBlock' = polHead + 1
    /\ escrowState' = "HELD"
    /\ UNCHANGED <<ethHead, commitBlock, abortBlock, revokeBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   paidCount, refundCount, reorgsUsed>>

\* Polygon PoS empty block advances finality confirmations on depositBlock
MinePolEmptyBlock ==
    /\ depositBlock > 0
    /\ polHead < MaxPolBlocks
    /\ polHead' = polHead + 1
    /\ UNCHANGED <<ethHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Polygon PoS fork of depth d in 1..MaxForkDepth rolls back blocks strictly above (polHead - d)
ReorgPolFork(d) ==
    /\ d \in 1..MaxForkDepth
    /\ reorgsUsed < MaxReorgs
    /\ polHead - d >= 1
    /\ depositBlock > polHead - d
    /\ reorgsUsed' = reorgsUsed + 1
    /\ polHead' = polHead - d
    /\ depositBlock' = 0
    /\ IF escrowState = "HELD" THEN escrowState' = "UNFUNDED" ELSE UNCHANGED escrowState
    /\ UNCHANGED <<ethHead, commitBlock, abortBlock, revokeBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   paidCount, refundCount>>

\* Seller broadcasts signed executeTradeTransfer into Ethereum L1 mempool
SubmitTransferToMempool ==
    /\ orderPlaced
    /\ ~transferInMempool
    /\ ~transferReverted
    /\ commitBlock = 0
    /\ escrowState = "HELD"
    /\ buyerEligible
    /\ issuerDecision = "COMMIT_AUTH"
    /\ transferInMempool' = TRUE
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Issuer broadcasts KYC revocation + HOLD tx into Ethereum L1 mempool (races transferInMempool!)
SubmitRevokeToMempool ==
    /\ orderPlaced
    /\ buyerEligible
    /\ ~revokeInMempool
    /\ revokeBlock = 0
    /\ authorityEpoch < MaxEpoch
    /\ revokeInMempool' = TRUE
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Mempool Race Winner A: transfer tx lands on-chain BEFORE revocation executes
MineEthTransferWin ==
    /\ transferInMempool
    /\ commitBlock = 0
    /\ buyerEligible
    /\ issuerDecision = "COMMIT_AUTH"
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ commitBlock' = ethHead + 1
    /\ commitEpoch' = decisionEpoch
    /\ transferInMempool' = FALSE
    /\ UNCHANGED <<polHead, abortBlock, revokeBlock, depositBlock,
                   revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Mempool Race Winner B (or post-commit revocation): revocation tx lands at block ethHead + 1
MineEthRevoke ==
    /\ revokeInMempool
    /\ buyerEligible
    /\ authorityEpoch < MaxEpoch
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ authorityEpoch' = authorityEpoch + 1
    /\ buyerEligible' = FALSE
    /\ revokeBlock' = ethHead + 1
    /\ revokeInMempool' = FALSE
    /\ IF commitBlock = 0 /\ issuerDecision /= "ABORT_FINAL"
       THEN /\ preCommitRevoked' = TRUE
            /\ issuerDecision' = "HOLD"
            /\ decisionEpoch' = authorityEpoch + 1
       ELSE IF commitBlock > 0 /\ ~EthCommitFinalized
            THEN /\ UNCHANGED preCommitRevoked
                 /\ issuerDecision' = "HOLD"
                 /\ decisionEpoch' = authorityEpoch + 1
            ELSE /\ UNCHANGED <<preCommitRevoked, issuerDecision, decisionEpoch>>
    /\ UNCHANGED <<polHead, commitBlock, abortBlock, depositBlock,
                   transferInMempool, transferReverted,
                   orderPlaced, orderEpoch, commitEpoch,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* L1 Mempool Revert: already-signed transfer tx lands AFTER on-chain revocation & reverts cleanly in EVM
ExecuteRevertedMempoolTransfer ==
    /\ transferInMempool
    /\ commitBlock = 0
    /\ (~buyerEligible \/ issuerDecision /= "COMMIT_AUTH")
    /\ transferInMempool' = FALSE
    /\ transferReverted' = TRUE
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   revokeInMempool, authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Issuer mines ABORT_FINAL on L1 when no canonical share commit exists
MineEthAbortFinal ==
    /\ orderPlaced
    /\ ~buyerEligible
    /\ commitBlock = 0
    /\ abortBlock = 0
    /\ issuerDecision = "HOLD"
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ abortBlock' = ethHead + 1
    /\ preCommitRevoked' = TRUE
    /\ issuerDecision' = "ABORT_FINAL"
    /\ decisionEpoch' = authorityEpoch
    /\ UNCHANGED <<polHead, commitBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, escrowState, paidCount, refundCount, reorgsUsed>>

\* Issuer mines higher-epoch COMMIT_AUTH override on L1 (clearing HOLD & prior revert flag)
MineEthOverride ==
    /\ orderPlaced
    /\ commitBlock = 0
    /\ abortBlock = 0
    /\ issuerDecision = "HOLD"
    /\ authorityEpoch < MaxEpoch
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ authorityEpoch' = authorityEpoch + 1
    /\ buyerEligible' = TRUE
    /\ issuerDecision' = "COMMIT_AUTH"
    /\ decisionEpoch' = authorityEpoch + 1
    /\ transferReverted' = FALSE
    /\ UNCHANGED <<polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool,
                   orderPlaced, orderEpoch, commitEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Ethereum empty block production advancing finality depth confirmations
MineEthEmptyBlock ==
    /\ (commitBlock > 0 \/ abortBlock > 0)
    /\ ethHead < MaxEthBlocks
    /\ ethHead' = ethHead + 1
    /\ UNCHANGED <<polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   escrowState, paidCount, refundCount, reorgsUsed>>

\* Ethereum fork reorganization of depth d in 1..MaxForkDepth drops blocks strictly above anc = ethHead - d.
\* Dropped share commit tx is re-injected back into L1 mempool to race canonical fork execution!
ReorgEthFork(d) ==
    /\ d \in 1..MaxForkDepth
    /\ reorgsUsed < MaxReorgs
    /\ ethHead - d >= 1
    /\ LET anc == ethHead - d
       IN /\ (commitBlock > anc \/ abortBlock > anc)
          /\ reorgsUsed' = reorgsUsed + 1
          /\ ethHead' = anc
          /\ IF commitBlock > anc
             THEN /\ commitBlock' = 0
                  /\ commitEpoch' = 0
                  /\ transferInMempool' = TRUE
                  /\ transferReverted' = FALSE
             ELSE UNCHANGED <<commitBlock, commitEpoch, transferInMempool, transferReverted>>
          /\ IF abortBlock > anc
             THEN /\ abortBlock' = 0
                  /\ issuerDecision' = "HOLD"
             ELSE UNCHANGED <<abortBlock, issuerDecision>>
    /\ UNCHANGED <<polHead, revokeBlock, depositBlock, revokeInMempool,
                   authorityEpoch, orderPlaced, orderEpoch, buyerEligible,
                   decisionEpoch, preCommitRevoked, escrowState, paidCount, refundCount>>

\* Runtime Guard + Escrow Payout (requires BOTH Polygon deposit finality & Ethereum commit finality!)
GuardPaySeller ==
    /\ escrowState = "HELD"
    /\ PolDepositFinalized
    /\ EthCommitFinalized
    /\ commitEpoch >= orderEpoch
    /\ commitEpoch > 0
    /\ abortBlock = 0
    /\ paidCount = 0 /\ refundCount = 0
    /\ escrowState' = "PAID"
    /\ paidCount' = paidCount + 1
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   refundCount, reorgsUsed>>

\* Runtime Guard + Escrow Refund (requires BOTH Polygon deposit finality & finalized Ethereum ABORT!)
GuardRefundBuyer ==
    /\ escrowState = "HELD"
    /\ PolDepositFinalized
    /\ EthAbortFinalized
    /\ commitBlock = 0
    /\ paidCount = 0 /\ refundCount = 0
    /\ escrowState' = "REFUNDED"
    /\ refundCount' = refundCount + 1
    /\ UNCHANGED <<ethHead, polHead, commitBlock, abortBlock, revokeBlock, depositBlock,
                   transferInMempool, revokeInMempool, transferReverted,
                   authorityEpoch, orderPlaced, orderEpoch, commitEpoch,
                   buyerEligible, issuerDecision, decisionEpoch, preCommitRevoked,
                   paidCount, reorgsUsed>>

TerminalStutter ==
    /\ escrowState \in {"PAID", "REFUNDED"}
    /\ UNCHANGED vars

Next ==
    \/ TerminalStutter
    \/ PlaceOrder
    \/ MinePolDeposit
    \/ MinePolEmptyBlock
    \/ \E d \in 1..MaxForkDepth : ReorgPolFork(d)
    \/ SubmitTransferToMempool
    \/ SubmitRevokeToMempool
    \/ MineEthTransferWin
    \/ MineEthRevoke
    \/ ExecuteRevertedMempoolTransfer
    \/ MineEthAbortFinal
    \/ MineEthOverride
    \/ MineEthEmptyBlock
    \/ \E d \in 1..MaxForkDepth : ReorgEthFork(d)
    \/ GuardPaySeller
    \/ GuardRefundBuyer

Spec == Init /\ [][Next]_vars

\* Concrete Block-Depth + L1 Mempool Race Safety Invariants (S1-S5)
SafetyInvariantBlockRace ==
    /\ TypeOK
    /\ paidCount <= 1 /\ refundCount <= 1 /\ (paidCount + refundCount) <= 1
    \* S2: Paid settlement implies Ethereum canonical share commit STILL exists AND meets K_ETH depth
    /\ (escrowState = "PAID") => (commitBlock > 0 /\ EthCommitFinalized)
    \* S3: No refund when canonical share commit exists on Ethereum
    /\ (commitBlock > 0) => (escrowState /= "REFUNDED")
    \* S4: Any mempool-race or pre-commit revocation prevents payout without strictly newer commitEpoch
    /\ (escrowState = "PAID" /\ preCommitRevoked) =>
        (commitEpoch > orderEpoch /\ issuerDecision /= "ABORT_FINAL")
    \* S5: Settled escrow requires canonical Polygon deposit at >= K_POL confirmations
    /\ (escrowState \in {"PAID", "REFUNDED"}) => (depositBlock > 0 /\ PolDepositFinalized)
    \* Mempool integrity: reverted transfer tx can never co-exist with canonical commitBlock = 0 unless reverted
    /\ transferReverted => (commitBlock = 0 /\ (~buyerEligible \/ issuerDecision /= "COMMIT_AUTH"))

=============================================================================
