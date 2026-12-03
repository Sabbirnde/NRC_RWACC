# Settlement Workflow & Authority Model

> **Design-Time Analysis Artifact (Figure 1, Box 2)**  
> Grounds the formal TLA+ models (`tla/`) and runtime enforcement (`packages/runtime/`, `contracts/`).

## 1. Cross-Chain Domain Architecture

A cross-chain DvP (Delivery-versus-Payment) trade involves two distinct ledgers and an off-chain/on-chain issuer compliance authority:

1. **Asset Ledger (Ethereum)**:
   - Hosts `TokenizedFundShare` (`tUSTB`, tokenized fund share) and `IssuerAuthorityRegistry`.
   - Tracks share balances, pending/committed transfers per `tradeId`, buyer KYC/eligibility status, and monotonic `authorityEpoch`.
2. **Payment Escrow Ledger (Polygon PoS)**:
   - Hosts `MockUSDC` (`USDC`) and `CrossChainSettlementEscrow`.
   - Locks buyer `USDC` in escrow bound to `(tradeId, buyer, seller, usdcAmount, minAuthorityEpoch)`.
   - Releases payment (`PAID` to seller) or refunds (`REFUNDED` to buyer), emitting immutable on-chain receipts.
3. **Issuer Authority**:
   - Maintains buyer eligibility (`ELIGIBLE` / `REVOKED`), increments a monotonic `authorityEpoch`, and (under Policy C) publishes versioned per-trade authorization records:
     `(tradeId, authorityEpoch, decision ∈ {COMMIT_AUTHORIZED, ABORT_FINAL, HOLD_REVIEW})`.

## 2. Adversarial Environment Assumptions

Following **RQ 4** and **RQ 5**, the formal model and runtime simulator explicitly model:
- **Mid-flight eligibility revocation**: Buyer loses eligibility after funding USDC on Polygon PoS and before Ethereum share transfer finalizes.
- **Post-commit eligibility revocation**: Buyer loses eligibility *after* Ethereum share transfer commits/finalizes, while cross-chain messages are still in flight.
- **Unreliable message delivery**: Messages carrying share events, issuer decisions, or receipts may arrive **late**, **more than once (duplicate)**, or **out of order**.
- **Blockchain reorganizations (reorgs)**: Unfinalized blocks on Ethereum (depth `< finalityDepth`) may be rolled back before canonical finality.

## 3. Compared Issuer Authorization Policies (RQ 3)

| Policy ID | Name | Mechanism | Behavior on Mid-Flight Revocation | Behavior Under Reorg / Reordering |
|---|---|---|---|---|
| `POLICY_A_ORDER_TIME` | Order-Time Eligibility Check | Checks `eligible(buyer)` once when the order is created; issues an unversioned order token. | **Safety violation (S4)**: Allows share transfer / payout to proceed for a revoked buyer without an epoch-bound authorization override. | Ignores subsequent revocation epochs. |
| `POLICY_B_TRANSFER_RECHECK` | Transfer-Time Re-Check | Re-queries live `eligible(buyer)` at Ethereum transfer time and/or at Polygon PoS escrow check without trade-bound decision versioning. | Avoids stale order approval, **but** live state races with cross-chain latency. | **Safety violation (S1/S3)**: If buyer is revoked right *after* Ethereum share transfer commits (or messages reorder/reorg), Polygon escrow reads `eligible=false` and refunds buyer **after ownership transferred**. |
| `POLICY_C_VERSIONED_EPOCH` | Versioned Authority-Epoch Decision Record (Proposed) | Binds every authorization and revocation to `(tradeId, authorityEpoch)` and waits for Ethereum finality (`finalityDepth`). | **Safe (`Hold` -> `Refund` or `Pay`)**: Pre-commit revocation produces `ABORT_FINAL` at newer `epoch`; once Ethereum confirms no canonical commit, escrow executes `REFUND_BUYER`. | **Satisfies S1–S5 & Conditional L1**: Finalized Ethereum share commit at an authorized `epoch` cannot be retroactively undone by later epochs -> `PAY_SELLER`. Unfinalized events stay in `HOLD_REVIEW`. |

## 4. Formal Verification Properties (TLA+ / TLC)

### Safety Invariants (`S1`–`S5`)
- **S1 (`MutualExclusionAndConservation`)**: No `tradeId` can enter both `PAID` and `REFUNDED`; escrow balance is conserved (paid or refunded at most once).
- **S2 (`NoPayWithoutFinalValidCommit`)**: `escrowState = PAID` implies the Ethereum share transfer is **finalized** on the canonical Ethereum chain.
- **S3 (`NoRefundAfterOwnershipTransfer`)**: If Ethereum share ownership has transferred canonically (`ethShareCommitted` finalized / canonical), `escrowState` must never become `REFUNDED`.
- **S4 (`IssuerAuthorizationCompliance`)**: No trade completes `PAID` if buyer eligibility was revoked *before* share transfer commit without a valid overriding `COMMIT_AUTHORIZED` decision at a strictly authorized epoch.
- **S5 (`EvidenceAndReplayIntegrity`)**: Every escrow transition matches the trade's exact `tradeId`, verified `authorityEpoch` ordering, and finalized chain evidence; duplicates, stale-epoch messages, or rolled-back reorg events cannot trigger transitions.

### Conditional Liveness (`L1`)
- **L1 (`EventualSettlementWithoutPermanentLock`)**: Under explicit environment fairness conditions:
  1. Ethereum and Polygon PoS eventually finalize canonical blocks (`finalityDepth` reached without infinite reorgs),
  2. Cross-chain evidence messages are eventually delivered (even if duplicated/reordered),
  3. The issuer eventually resolves any `HOLD_REVIEW` into either `COMMIT_AUTHORIZED` or `ABORT_FINAL` (bounded review assumption),
  every funded escrow eventually satisfies `<>(escrowState ∈ {"PAID", "REFUNDED"})`.
