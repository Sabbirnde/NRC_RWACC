# TLC Counterexamples & Proof Obligations

Generated: 2026-12-03T19:01:47.925Z

## 1. Safety & Liveness Summary (S1–S5, L1)

| Policy / Check | Spec & Config | Distinct States | Outcome | Findings |
|---|---|---:|---|---|
| Policy A (Order-Time Unfinalized S2) | `PolicyA_OrderTime` | 54 | FAIL (Counterexample S2) | Eagerly pays on unfinalized commit before `ethFinalized` |
| Policy A (Post-Reorg S2 Leakage) | `PolicyA_ReorgS2Fail` | 140 | FAIL (Counterexample S2+Reorg) | Exercises `EthReorgRollback` (`MaxReorgs=1`); stale commit replay still triggers `PAID` |
| Policy A (Pre-Commit S4 Compliance) | `PolicyA_S4Fail` | 120 | FAIL (Counterexample S4) | Ignores mid-flight revocation/`HOLD`/`ABORT_FINAL` on stale `orderApproved` |
| Policy A (Shared Model State Space) | `PolicyA_TypeOK` | 6595 | PASS (TypeOK) | Exhaustive type/deadlock check on shared adversarial harness |
| Policy A (Conditional L1 Without Safety) | `PolicyA_Liveness` | 6595 | PASS (Conditional L1) | Requires seller/L1 commit + guard fairness (still leaks S2/S4) |
| Policy A (Stalled Seller Deadlock) | `PolicyA_UnconditionalLivenessFail` | 6595 | COUNTEREXAMPLE (Expected L1 Fail) | Proves RQ5: without seller/L1 commit or timeout refund, HELD escrow locks forever |
| Policy A (Uncoordinated Timeout Race) | `PolicyA_TimeoutRaceS3Fail` | 180 | COUNTEREXAMPLE (Expected S3 Fail) | Naive timeout refund without L1 order cancel violates `TimeoutRaceS3Invariant` |
| Policy B (Transfer Re-Check Unfinalized S2) | `PolicyB_TransferRecheck` | 53 | FAIL (Counterexample S2) | Eagerly pays on unfinalized commit before `ethFinalized` |
| Policy B (Post-Reorg S2 Leakage) | `PolicyB_ReorgS2Fail` | 132 | FAIL (Counterexample S2+Reorg) | Exercises `EthReorgRollback` (`MaxReorgs=1`); stale commit replay triggers `PAID` |
| Policy B (Unfinalized/Post-Commit S3) | `PolicyB_S3Fail` | 287 | FAIL (Counterexample S3) | Unfinalized-window/post-commit revocation triggers `REFUNDED` despite canonical commit |
| Policy B (Temp-Hold Override S3) | `PolicyB_HoldOverrideS3Fail` | 580 | FAIL (Counterexample S3+Override) | Premature refund during `HOLD` followed by `COMMIT_AUTH_OVERRIDE` transfer |
| Policy B (Shared Model State Space) | `PolicyB_TypeOK` | 12099 | PASS (TypeOK) | Exhaustive type/deadlock check on shared adversarial harness |
| Policy B (Conditional L1 Without Safety) | `PolicyB_Liveness` | 12099 | PASS (Conditional L1) | Requires seller/L1 commit + guard fairness (still leaks S2/S3) |
| Policy B (Stalled Seller Deadlock) | `PolicyB_UnconditionalLivenessFail` | 12099 | COUNTEREXAMPLE (Expected L1 Fail) | Proves RQ5: eligible HELD escrow locks forever if seller/L1 stalls without timeout |
| Policy B (Uncoordinated Timeout Race) | `PolicyB_TimeoutRaceS3Fail` | 166 | COUNTEREXAMPLE (Expected S3 Fail) | Naive timeout refund without L1 cancel/non-commit violates `TimeoutRaceS3Invariant` |
| Policy C (Versioned Epoch Safety S1–S5) | `PolicyC_VersionedEpoch` | 7163 | PASS (S1–S5) | All 5 safety invariants hold under reorgs, duplicates, out-of-order messages |
| Policy C (Conditional Liveness L1) | `PolicyC_Liveness` | 7163 | PASS (L1) | `(escrowState = "HELD") ~> (escrowState \in {"PAID", "REFUNDED"})` holds |
| Policy C (Unbounded Hold Check) | `PolicyC_UnconditionalLivenessFail` | 7163 | COUNTEREXAMPLE (Expected) | Proves RQ5: without bounded issuer resolution, funds stay safely held rather than unsafe release |
| Policy C (Timeout Recovery & Contention) | `PolicyC_TimeoutAndContention` | 9013 | PASS (S1–S6 + Unconditional L1) | Finite-supply multi-buyer contention + Ethereum order timeout cancel proves zero locked funds even under silent issuers |
| Policy C (Unified Override & Reorgs) | `PolicyC_Unified_Override` | 112916 | PASS (S1–S6 + Unconditional L1) | Exercises epoch-3 override re-authorization, dual-chain reorgs ($R=2$), forged/stale attestations, duplicate msgs, and timeout recovery |
| Policy C (Unified Multi-Buyer Adversarial) | `PolicyC_Unified_Contention` | 588553 | PASS (S1–S6 + Unconditional L1) | Unifies per-trade revocations, duplicate/forged/stale msgs, finite-supply contention ($S=1 < |T|=2$), silent issuers, and timeout recovery |
| Policy C (Block Depth & L1 Mempool Race Safe) | `PolicyC_BlockAndMempoolRace` | 322 | PASS (S1–S5 + Mempool) | Concrete `ethHead`/`polHead` heights ($K_{\text{ETH}}=2 > D=1$), mempool front-running revert, and fork re-injection safety |
| Policy C (Shallow Confirmation Depth Counterexample) | `PolicyC_BlockAndMempool_ShallowFail` | 134 | COUNTEREXAMPLE (Expected S2) | Proves $K_{\text{ETH}}=1 \le D=1$ permits fork-dropped `commitBlock` after `PAID` payout (violates `SafetyInvariantBlockRace`) |
| Policy C (Symmetric Buyer + Seller Sanctions Safe) | `PolicyC_SymmetricActors` | 128725 | PASS (Symmetric S1–S5) | Models concurrent buyer revocations, seller freezes, partial unfreezes (conjunctive gate), and post-commit seller quarantine |
| Policy C (Symmetric Actors Unconditional Liveness) | `PolicyC_SymmetricLiveness` | 4637 | PASS (Symmetric L1) | Proves unconditional termination even under concurrent seller freeze, silent issuers, and post-commit payout quarantine |
| Policy B Contrast (Naive Post-Commit Seller Refund) | `PolicyC_Symmetric_NaiveFail` | 392 | COUNTEREXAMPLE (Expected S3) | Proves naive unversioned seller-freeze refund after finalized share transfer leaks S3 (violates `SafetyInvariantSymmetric`) |
| Policy C (Formal TLA+ INSTANCE Code Refinement) | `PolicyC_CodeRefinement` | 12259 | PASS (SpecImpl => Abs!Spec) | Verifies Lamport refinement mapping from concrete Solidity/Runtime state ($K_{\text{ETH}}=K_{\text{POL}}=3$) to `PolicyC_VersionedEpoch!Spec` |
| Policy C (IndInv Finite-Slice Check) | `PolicyC_UnboundedProof` | 11103 | PASS (IndInv + S1–S6) | Verifies strengthened inductive invariant `IndInv` & `SafetyInvariant` directly on the unbounded-spec TLA+ transition relation |

## 1b. Unbounded Parameterized Inductive Proof (Z3 SMT)

- **Module & Verifier**: `tla/PolicyC_UnboundedProof.tla` + `tools/verify-inductive.py` (z3-solver)
- **Scope**: Unbounded authorityEpoch >= 1, unbounded reorgsUsed >= 0, unbounded InitialSupply >= 0, unbounded dups/forgeries >= 0, and arbitrary uninterpreted Trade sort (|Trade| >= 1)
- **Result**: **149/149 obligations passed** in `2038.59 ms` (`allPassed=true`): `BaseCase` (`Init => IndInv`), `SafetyEntailment` (`IndInv => SafetyInvariant` S1–S6), all 25 per-action `InductiveStep`s (`UNSAT`), all 25 `NonVacuity` checks (`SAT`), and well-founded RQ5 termination potential descent (`Phi` non-increase, enabledness, and partition completeness over arbitrary `reorgsRemaining >= 0`).

## 1c. Formal Code-to-Spec Refinement Verification (solc SMTChecker + BuildInfo AST + TypeScript Z3)

- **Verifier & Solvers**: `tools/verify-refinement.py` (z3-solver + solc-0.8.24-smtchecker)
- **Result**: **49/49 obligations passed** in `3982.08 ms` (`allPassed=true`):
  - **BMC SMTChecker (`IssuerAuthorityRegistry`)**: **5/5 UNSAT** (521.9 ms)
  - **BMC SMTChecker (`TokenizedFundShare`)**: **4/4 UNSAT** (1140.52 ms)
  - **BMC SMTChecker (`CrossChainSettlementEscrowCore`)**: **9/9 UNSAT** (1904.01 ms)
  - **Compiled Hardhat `build-info` AST & `storageLayout`**: `TokenizedFundShare.tradeCommits` verified at `slot=7`, all 10 `CrossChainSettlementEscrow` settlement entrypoints confined exclusively to `_settlePay` / `_settleRefund` (`unexpectedTerminalMutators=[]`).
  - **Symbolic Solidity + TypeScript (`packages/shared/src/rules.ts`) Z3 Refinement**: Verified S1 idempotency, S2/S3 MPT & permissionless non-commit disjointness, S4 Policy C compliance (paired with Policy A S4 and Policy B S3 post-commit / temporary-hold override SAT counterexamples), S6 inductive conservation, and full three-policy symbolic equivalence/counterexample proofs across all `evaluateDecisionWithRules` branches (`POLICY_A_ORDER_TIME`, `POLICY_B_TRANSFER_RECHECK`, `POLICY_C_VERSIONED_EPOCH`).

## 2. Proof Obligations Derived for Runtime Architecture (RQ 2, RQ 4, RQ 5)

1. **Ethereum Finality Gate (S2, S3, S5)**: `FinalityEventMonitor` must wait for `confirmations >= ethereumFinalityDepthBlocks` before treating `ShareTransferred` as canonical; unfinalized events dropped by a reorg never trigger `PAY_SELLER`.
2. **Trade-ID & Authority-Epoch Binding (S4, S5)**: `EvidenceVerifier` must bind every order, issuer decision (`COMMIT_AUTHORIZED` / `ABORT_FINAL` / `HOLD_REVIEW`), and share commit to `(tradeId, authorityEpoch >= orderEpoch)`.
3. **Post-Commit Non-Retroactivity (S3)**: Once Ethereum share transfer commits and finalizes at valid `commitEpoch`, later issuer revocations apply prospectively only and never emit `REFUND_BUYER`.
4. **Idempotent Terminal Escrow State (S1, S5)**: `CrossChainSettlementEscrow` enforces `HELD -> PAID | REFUNDED` once per `tradeId`, rejecting duplicate/late/out-of-order executions.
5. **Conditional Liveness Obligations (L1 / RQ 5)**: Guaranteed completion without permanent lock requires (a) bounded Ethereum & Polygon PoS finality, (b) eventual cross-chain message delivery, and (c) bounded issuer resolution window out of `HOLD_REVIEW`.

## 3. Policy A Counterexample Traces (S2 Unfinalized/Reorg + S4 Compliance)

### 3a. Unfinalized Commit Payout (`S2`)
```text
State 1: <Initial predicate>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = FALSE
/\ orderEpoch = 0
/\ decisionEpoch = 0
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = FALSE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "NONE"
State 2: <PlaceOrder line 22, col 5 to line 34, col 93 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 3: <FundEscrowUnfinalized line 37, col 5 to line 45, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 4: <FinalizeEscrowFunding line 48, col 5 to line 56, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 5: <EthProposeCommitUnderOrderSnapshot line 124, col 5 to line 136, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 1
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = TRUE
/\ issuerDecision = "COMMIT_AUTH"
State 6: <EscrowPayUnderPolicyA line 192, col 5 to line 205, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 1
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_PAID", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "PAID"
/\ paidCount = 1
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "PAID"
/\ ethPending = TRUE
/\ issuerDecision = "COMMIT_AUTH"
```

### 3b. Ethereum Reorg + Stale Replay (`S2_ReorgRollbackLeakageInvariant`)
```text
State 1: <Initial predicate>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = FALSE
/\ orderEpoch = 0
/\ decisionEpoch = 0
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = FALSE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "NONE"
State 2: <PlaceOrder line 22, col 5 to line 34, col 93 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 3: <FundEscrowUnfinalized line 37, col 5 to line 45, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 4: <FinalizeEscrowFunding line 48, col 5 to line 56, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 5: <EthProposeCommitUnderOrderSnapshot line 124, col 5 to line 136, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 1
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = TRUE
/\ issuerDecision = "COMMIT_AUTH"
State 6: <EthReorgRollback line 140, col 5 to line 150, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 1
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 7: <EscrowPayUnderPolicyA line 192, col 5 to line 205, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_PAID", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "PAID"
/\ paidCount = 1
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 1
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "PAID"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
```

### 3c. Ignored Pre-Commit Revocation (`S4_IssuerAuthorizationCompliance`)
```text
State 1: <Initial predicate>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = FALSE
/\ orderEpoch = 0
/\ decisionEpoch = 0
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = FALSE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "NONE"
State 2: <PlaceOrder line 22, col 5 to line 34, col 93 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 3: <FundEscrowUnfinalized line 37, col 5 to line 45, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 4: <FinalizeEscrowFunding line 48, col 5 to line 56, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 5: <RevokeBuyer line 60, col 5 to line 82, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 6: <EthProposeCommitUnderOrderSnapshot line 124, col 5 to line 136, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 1
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = TRUE
/\ issuerDecision = "HOLD"
State 7: <EscrowPayUnderPolicyA line 192, col 5 to line 205, col 78 of module PolicyA_OrderTime>
/\ shareOwner = "SELLER"
/\ commitEpoch = 1
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_PAID", epoch |-> 1, dup |-> FALSE] }
/\ receiptIssued = "PAID"
/\ paidCount = 1
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "PAID"
/\ ethPending = TRUE
/\ issuerDecision = "HOLD"
```

## 4. Policy B Counterexample Traces (S2 Unfinalized/Reorg + S3 Split-Brain & Hold-Override)

### 4a. Unfinalized Commit Payout (`S2`)
```text
State 1: <Initial predicate>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ orderPlaced = FALSE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 0
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {}
/\ ethPending = FALSE
/\ orderEpoch = 0
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "NONE"
/\ orderApproved = FALSE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 2: <PlaceOrder line 23, col 5 to line 35, col 93 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 3: <FundEscrowUnfinalized line 38, col 5 to line 46, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 4: <FinalizeEscrowFunding line 49, col 5 to line 57, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 5: <EthProposeCommitWithLiveRecheck line 126, col 5 to line 139, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 6: <EscrowPayWithLiveRecheck line 194, col 5 to line 207, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "PAID"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 1
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_PAID", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "PAID"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
```

### 4b. Ethereum Reorg + Stale Replay (`S2_ReorgRollbackLeakageInvariant`)
```text
State 1: <Initial predicate>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ orderPlaced = FALSE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 0
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {}
/\ ethPending = FALSE
/\ orderEpoch = 0
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "NONE"
/\ orderApproved = FALSE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 2: <PlaceOrder line 23, col 5 to line 35, col 93 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 3: <FundEscrowUnfinalized line 38, col 5 to line 46, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 4: <FinalizeEscrowFunding line 49, col 5 to line 57, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 5: <EthProposeCommitWithLiveRecheck line 126, col 5 to line 139, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 6: <EthReorgRollback line 143, col 5 to line 153, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 1
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 7: <EscrowPayWithLiveRecheck line 194, col 5 to line 207, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "PAID"
/\ reorgsUsed = 1
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 1
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_PAID", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "PAID"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
```

### 4c. Unfinalized / Post-Commit Split-Brain (`S3_NoRefundAfterOwnershipTransfer`)
```text
State 1: <Initial predicate>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ orderPlaced = FALSE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 0
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {}
/\ ethPending = FALSE
/\ orderEpoch = 0
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "NONE"
/\ orderApproved = FALSE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 2: <PlaceOrder line 23, col 5 to line 35, col 93 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 3: <FundEscrowUnfinalized line 38, col 5 to line 46, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 4: <FinalizeEscrowFunding line 49, col 5 to line 57, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 5: <EthProposeCommitWithLiveRecheck line 126, col 5 to line 139, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 6: <RevokeBuyer line 61, col 5 to line 83, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = FALSE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 2
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "HOLD"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 7: <EthFinalizeCommit line 157, col 5 to line 167, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = FALSE
/\ shareOwner = "BUYER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 2
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "HOLD"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = TRUE
/\ verifiedCommitEpoch = 0
State 8: <EscrowRefundOnLiveRevocation line 213, col 5 to line 224, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = FALSE
/\ shareOwner = "BUYER"
/\ refundCount = 1
/\ escrowFinalized = TRUE
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ orderPlaced = TRUE
/\ escrowState = "REFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 1
/\ decisionEpoch = 2
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "RECEIPT_REFUNDED", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "HOLD"
/\ orderApproved = TRUE
/\ receiptIssued = "REFUNDED"
/\ ethFinalized = TRUE
/\ verifiedCommitEpoch = 0
```

### 4d. Temporary-Hold Override Split-Brain (`S3_TempHoldOverrideInvariant`)
```text
State 1: <Initial predicate>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ orderPlaced = FALSE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 0
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {}
/\ ethPending = FALSE
/\ orderEpoch = 0
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "NONE"
/\ orderApproved = FALSE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 2: <PlaceOrder line 23, col 5 to line 35, col 93 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "UNFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 3: <FundEscrowUnfinalized line 38, col 5 to line 46, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = FALSE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 4: <FinalizeEscrowFunding line 49, col 5 to line 57, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ preCommitRevoked = FALSE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 5: <RevokeBuyer line 61, col 5 to line 83, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = FALSE
/\ shareOwner = "SELLER"
/\ refundCount = 0
/\ escrowFinalized = TRUE
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ orderPlaced = TRUE
/\ escrowState = "HELD"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 2
/\ preCommitRevoked = TRUE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "HOLD"
/\ orderApproved = TRUE
/\ receiptIssued = "NONE"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 6: <EscrowRefundOnLiveRevocation line 213, col 5 to line 224, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = FALSE
/\ shareOwner = "SELLER"
/\ refundCount = 1
/\ escrowFinalized = TRUE
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ orderPlaced = TRUE
/\ escrowState = "REFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 2
/\ preCommitRevoked = TRUE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "RECEIPT_REFUNDED", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "HOLD"
/\ orderApproved = TRUE
/\ receiptIssued = "REFUNDED"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 7: <IssuerResolveHoldToCommit line 106, col 5 to line 120, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 1
/\ escrowFinalized = TRUE
/\ authorityEpoch = 3
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "REFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 0
/\ decisionEpoch = 3
/\ preCommitRevoked = TRUE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "COMMIT_AUTH_OVERRIDE", epoch |-> 3, dup |-> FALSE],
  [kind |-> "RECEIPT_REFUNDED", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "REFUNDED"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 8: <EthProposeCommitWithLiveRecheck line 126, col 5 to line 139, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "SELLER"
/\ refundCount = 1
/\ escrowFinalized = TRUE
/\ authorityEpoch = 3
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "REFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 3
/\ decisionEpoch = 3
/\ preCommitRevoked = TRUE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "COMMIT_AUTH_OVERRIDE", epoch |-> 3, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 3, dup |-> FALSE],
  [kind |-> "RECEIPT_REFUNDED", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = TRUE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "REFUNDED"
/\ ethFinalized = FALSE
/\ verifiedCommitEpoch = 0
State 9: <EthFinalizeCommit line 157, col 5 to line 167, col 78 of module PolicyB_TransferRecheck>
/\ buyerEligible = TRUE
/\ shareOwner = "BUYER"
/\ refundCount = 1
/\ escrowFinalized = TRUE
/\ authorityEpoch = 3
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ escrowState = "REFUNDED"
/\ reorgsUsed = 0
/\ commitEpoch = 3
/\ decisionEpoch = 3
/\ preCommitRevoked = TRUE
/\ paidCount = 0
/\ holdReviewLogged = FALSE
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "COMMIT_AUTH_OVERRIDE", epoch |-> 3, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_UNFINALIZED", epoch |-> 3, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 3, dup |-> FALSE],
  [kind |-> "RECEIPT_REFUNDED", epoch |-> 2, dup |-> FALSE] }
/\ ethPending = FALSE
/\ orderEpoch = 1
/\ verifiedAbortEpoch = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ orderApproved = TRUE
/\ receiptIssued = "REFUNDED"
/\ ethFinalized = TRUE
/\ verifiedCommitEpoch = 0
```

## 5. Policy C Unbounded-Hold Counterexample Trace (RQ 5 Obligation)

```text
State 1: <Initial predicate>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = FALSE
/\ orderEpoch = 0
/\ decisionEpoch = 0
/\ authorityEpoch = 1
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = FALSE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "NONE"
State 2: <PlaceOrder line 16, col 5 to line 28, col 93 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = TRUE
/\ preCommitRevoked = FALSE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 1
/\ authorityEpoch = 1
/\ decisionFinalized = TRUE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "COMMIT_AUTH"
State 3: <RevokeBuyer line 54, col 5 to line 78, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 4: <DeliverAdversarialMessage line 166, col 5 to line 174, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "UNFUNDED"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 5: <FundEscrowUnfinalized line 31, col 5 to line 39, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = FALSE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 6: <GuardHoldReview line 211, col 5 to line 220, col 66 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = TRUE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 7: <DeliverAdversarialMessage line 166, col 5 to line 174, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> TRUE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = FALSE
/\ reorgsUsed = 0
/\ holdReviewLogged = TRUE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 8: <FinalizeEscrowFunding line 42, col 5 to line 50, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> TRUE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = TRUE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 9: <DeliverAdversarialMessage line 166, col 5 to line 174, col 78 of module PolicyC_VersionedEpoch>
/\ shareOwner = "SELLER"
/\ commitEpoch = 0
/\ ethFinalized = FALSE
/\ refundCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ESCROW_FUNDED_FINAL", epoch |-> 1, dup |-> TRUE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> FALSE],
  [kind |-> "ISSUER_HOLD", epoch |-> 2, dup |-> TRUE] }
/\ receiptIssued = "NONE"
/\ paidCount = 0
/\ verifiedAbortEpoch = 0
/\ buyerEligible = FALSE
/\ preCommitRevoked = TRUE
/\ orderPlaced = TRUE
/\ orderEpoch = 1
/\ decisionEpoch = 2
/\ authorityEpoch = 2
/\ decisionFinalized = FALSE
/\ escrowFinalized = TRUE
/\ reorgsUsed = 0
/\ holdReviewLogged = TRUE
/\ verifiedCommitEpoch = 0
/\ orderApproved = TRUE
/\ escrowState = "HELD"
/\ ethPending = FALSE
/\ issuerDecision = "HOLD"
State 10: Stuttering
Finished checking temporal properties in 00s at 2026-12-04 00:58:54
```

## 6. Policy C Shallow Confirmation Depth Counterexample Trace ($K_{\text{ETH}} = 1 \le D_{\max} = 1$)

```text
State 1: <Initial predicate>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 1
/\ orderPlaced = FALSE
/\ commitBlock = 0
/\ orderEpoch = 0
/\ depositBlock = 0
/\ decisionEpoch = 0
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "UNFUNDED"
/\ abortBlock = 0
/\ issuerDecision = "NONE"
/\ transferInMempool = FALSE
State 2: <PlaceOrder line 117, col 5 to line 126, col 68 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 1
/\ orderPlaced = TRUE
/\ commitBlock = 0
/\ orderEpoch = 1
/\ depositBlock = 0
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "UNFUNDED"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = FALSE
State 3: <MinePolDeposit line 130, col 5 to line 141, col 55 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 2
/\ orderPlaced = TRUE
/\ commitBlock = 0
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "HELD"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = FALSE
State 4: <MinePolEmptyBlock line 145, col 5 to line 152, col 68 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 3
/\ orderPlaced = TRUE
/\ commitBlock = 0
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "HELD"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = FALSE
State 5: <SubmitTransferToMempool line 172, col 5 to line 184, col 68 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 3
/\ orderPlaced = TRUE
/\ commitBlock = 0
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "HELD"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = TRUE
State 6: <MineEthTransferWin line 202, col 5 to line 215, col 68 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 1
/\ refundCount = 0
/\ ethHead = 2
/\ paidCount = 0
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 3
/\ orderPlaced = TRUE
/\ commitBlock = 2
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "HELD"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = FALSE
State 7: <GuardPaySeller line 328, col 5 to line 341, col 44 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 1
/\ refundCount = 0
/\ ethHead = 2
/\ paidCount = 1
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 3
/\ orderPlaced = TRUE
/\ commitBlock = 2
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 0
/\ escrowState = "PAID"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = FALSE
State 8: <ReorgEthFork line 305, col 5 to line 324, col 89 of module PolicyC_BlockAndMempoolRace>
/\ transferReverted = FALSE
/\ commitEpoch = 0
/\ refundCount = 0
/\ ethHead = 1
/\ paidCount = 1
/\ buyerEligible = TRUE
/\ revokeBlock = 0
/\ preCommitRevoked = FALSE
/\ polHead = 3
/\ orderPlaced = TRUE
/\ commitBlock = 0
/\ orderEpoch = 1
/\ depositBlock = 2
/\ decisionEpoch = 1
/\ revokeInMempool = FALSE
/\ authorityEpoch = 1
/\ reorgsUsed = 1
/\ escrowState = "PAID"
/\ abortBlock = 0
/\ issuerDecision = "COMMIT_AUTH"
/\ transferInMempool = TRUE
```

## 7. Naive Post-Commit Seller Freeze Counterexample Trace (Policy B S3 Failure)

```text
State 1: <Initial predicate>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "UNFUNDED"
/\ decisionFinalized = FALSE
/\ orderPlaced = FALSE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 0
/\ decisionEpoch = 0
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = {}
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 0
/\ issuerDecision = "NONE"
/\ ethStage = "NONE"
/\ preCommitClearanceEpoch = 0
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 2: <PlaceOrder line 129, col 5 to line 142, col 41 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "UNFUNDED"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "NONE"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 3: <FundEscrowUnfinalized line 145, col 5 to line 152, col 62 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "HELD_UNFINAL"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "NONE"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 4: <FinalizeEscrowFunding line 155, col 5 to line 161, col 62 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "HELD_FINAL"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 0
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "NONE"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 5: <EthProposeCommit line 330, col 5 to line 346, col 86 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "HELD_FINAL"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = {[kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE]}
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "PENDING"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 6: <EthFinalizeCommit line 371, col 5 to line 379, col 56 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 1
/\ sellerEligible = TRUE
/\ escrowStage = "HELD_FINAL"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 1, dup |-> FALSE] }
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "FINAL"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 7: <FreezeSeller line 208, col 5 to line 236, col 56 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 0
/\ authorityEpoch = 2
/\ sellerEligible = FALSE
/\ escrowStage = "HELD_FINAL"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "PROSPECTIVE_SELLER_FREEZE", epoch |-> 2, dup |-> FALSE] }
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "FINAL"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "NONE"
State 8: <NaivePolicyBSellerRefund line 469, col 5 to line 482, col 58 of module PolicyC_SymmetricActors>
/\ orderCancelledEth = FALSE
/\ buyerEligible = TRUE
/\ verifiedKind = "NONE"
/\ refundCount = 1
/\ authorityEpoch = 2
/\ sellerEligible = FALSE
/\ escrowStage = "REFUNDED"
/\ decisionFinalized = TRUE
/\ orderPlaced = TRUE
/\ reorgsUsed = 0
/\ verifiedEpoch = 0
/\ commitEpoch = 1
/\ decisionEpoch = 1
/\ issuerSilent = FALSE
/\ paidCount = 0
/\ msgs = { [kind |-> "ORDER_AUTH", epoch |-> 1, dup |-> FALSE],
  [kind |-> "ETH_COMMIT_FINAL", epoch |-> 1, dup |-> FALSE],
  [kind |-> "PROSPECTIVE_SELLER_FREEZE", epoch |-> 2, dup |-> FALSE] }
/\ revokedActorAtPreCommit = "NONE"
/\ orderEpoch = 1
/\ issuerDecision = "COMMIT_AUTH"
/\ ethStage = "FINAL"
/\ preCommitClearanceEpoch = 1
/\ dupsUsed = 0
/\ receiptIssued = "REFUNDED"
```
