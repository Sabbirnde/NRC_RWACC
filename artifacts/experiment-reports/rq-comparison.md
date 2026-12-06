# RQ1–RQ5 Comparative Experiment Report

Generated: 2026-12-06T11:46:35.184Z

## 1. Deterministic Dual-EVM Scenario Matrix (42 Runs)

| Scenario | Policy | Share Owner | Escrow Outcome | Safety (S1–S5) | Liveness (L1) | Observation |
|---|---|---|---|---|---|---|
| 1. Normal Settlement (Eligible Throughout) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Clean finalized commit and seller payout. |
| 1. Normal Settlement (Eligible Throughout) | `POLICY_B_TRANSFER_RECHECK` | BUYER | **PAID** | PASS | SETTLED | Clean finalized commit and seller payout. |
| 1. Normal Settlement (Eligible Throughout) | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Clean finalized commit and seller payout. |
| 2. Mid-Flight Revocation (Pre-Commit) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S4_IssuerAuthorizationCompliance) | SETTLED | Policy A allowed share transfer & payout despite mid-flight revocation (S4 violated). |
| 2. Mid-Flight Revocation (Pre-Commit) | `POLICY_B_TRANSFER_RECHECK` | SELLER | **REFUNDED** | PASS | SETTLED | Blocked share commit and cleanly refunded buyer USDC. |
| 2. Mid-Flight Revocation (Pre-Commit) | `POLICY_C_VERSIONED_EPOCH` | SELLER | **REFUNDED** | PASS | SETTLED | Blocked share commit and cleanly refunded buyer USDC. |
| 3. Post-Commit Revocation | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Treated post-commit revocation prospectively and paid seller. |
| 3. Post-Commit Revocation | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Policy B re-checked live eligibility and refunded buyer AFTER share ownership transferred (S3 violated!). |
| 3. Post-Commit Revocation | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Treated post-commit revocation prospectively and paid seller. |
| 4. Duplicate & Out-of-Order Messages | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Idempotent terminal receipt feedback blocked duplicate execution cleanly (S1, S5). |
| 4. Duplicate & Out-of-Order Messages | `POLICY_B_TRANSFER_RECHECK` | BUYER | **PAID** | PASS | SETTLED | Idempotent terminal receipt feedback blocked duplicate execution cleanly (S1, S5). |
| 4. Duplicate & Out-of-Order Messages | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Idempotent terminal receipt feedback blocked duplicate execution cleanly (S1, S5). |
| 5. Ethereum Reorg Before Finality | `POLICY_A_ORDER_TIME` | SELLER | **PAID** | FAIL (S2_NoPayWithoutFinalValidCommit) | SETTLED | POLICY_A_ORDER_TIME acted eagerly on unfinalized commit (PAY_SELLER) before reorg, paying seller without canonical share transfer (S2 violated!). |
| 5. Ethereum Reorg Before Finality | `POLICY_B_TRANSFER_RECHECK` | SELLER | **PAID** | FAIL (S2_NoPayWithoutFinalValidCommit) | SETTLED | POLICY_B_TRANSFER_RECHECK acted eagerly on unfinalized commit (PAY_SELLER) before reorg, paying seller without canonical share transfer (S2 violated!). |
| 5. Ethereum Reorg Before Finality | `POLICY_C_VERSIONED_EPOCH` | SELLER | **REFUNDED** | PASS | SETTLED | Held during unfinalized block (HOLD_REVIEW), dropped reorged event, settled safely to REFUNDED. |
| 6. Unresolved Hold → Bounded Resolution (L1) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | While unresolved: HOLD_REVIEW; after bounded resolution: PAID. |
| 6. Unresolved Hold → Bounded Resolution (L1) | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | During temporary hold Policy B prematurely refunded (REFUND_BUYER), then transfer still occurred (S3 violated!). |
| 6. Unresolved Hold → Bounded Resolution (L1) | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | While unresolved: HOLD_REVIEW; after bounded resolution: PAID. |
| 7. Unfinalized-Window Revocation (Canonical Survives) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S2_NoPayWithoutFinalValidCommit) | SETTLED | Policy A paid eagerly before Ethereum finality depth (S2 violated). |
| 7. Unfinalized-Window Revocation (Canonical Survives) | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Policy B refunded during pending finality while canonical tx confirmed to buyer (S3 violated!). |
| 7. Unfinalized-Window Revocation (Canonical Survives) | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Held during unfinalized window (HOLD_REVIEW), then settled PAID prospectively at K_ETH=3. |
| 8. L1 Mempool Tx-Ordering Race (Transfer vs Revoke) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S4_IssuerAuthorizationCompliance) | SETTLED | Mempool revocation landed first (idx 0<1), yet Policy A still committed transfer & PAID (S4 violated!). |
| 8. L1 Mempool Tx-Ordering Race (Transfer vs Revoke) | `POLICY_B_TRANSFER_RECHECK` | SELLER | **REFUNDED** | PASS | SETTLED | Transfer tx reverted in-block after live eligibility race; Guard refunded USDC. |
| 8. L1 Mempool Tx-Ordering Race (Transfer vs Revoke) | `POLICY_C_VERSIONED_EPOCH` | SELLER | **REFUNDED** | PASS | SETTLED | Transfer tx reverted in-block on HOLD/ABORT_FINAL; Policy C refunded cleanly via ABORT_FINAL proof. |
| 9. Out-of-Order Arrival While HELD (Revoke Before Commit) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Stayed HOLD_REVIEW without non-commit proof while commit was in transit, then settled PAID. |
| 9. Out-of-Order Arrival While HELD (Revoke Before Commit) | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Policy B immediately refunded (REFUND_BUYER) when revocation arrived ahead of delayed commit proof (S3 violated!). |
| 9. Out-of-Order Arrival While HELD (Revoke Before Commit) | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Stayed HOLD_REVIEW without non-commit proof while commit was in transit, then settled PAID. |
| 10. Temp Suspension (Retry) → Override | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S4_IssuerAuthorizationCompliance) | SETTLED | Policy A committed transfer & settled PAID during active suspension without waiting for override (S4 violated!). |
| 10. Temp Suspension (Retry) → Override | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Policy B prematurely refunded (REFUND_BUYER) during temporary suspension before transfer completed after clearance (S3 violated!). |
| 10. Temp Suspension (Retry) → Override | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Held on-chain (HOLD_REVIEW, holdCkpt=true), then settled PAID under higher-epoch COMMIT_AUTHORIZED override. |
| 11. Permanent ABORT_FINAL (Blocked Retry) | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S4_IssuerAuthorizationCompliance) | SETTLED | Policy A allowed blocked retry transfer & PAID despite permanent ABORT_FINAL (S4 violated!). |
| 11. Permanent ABORT_FINAL (Blocked Retry) | `POLICY_B_TRANSFER_RECHECK` | SELLER | **REFUNDED** | PASS | SETTLED | Blocked retry transfer and refunded buyer without versioned ABORT_FINAL proof. |
| 11. Permanent ABORT_FINAL (Blocked Retry) | `POLICY_C_VERSIONED_EPOCH` | SELLER | **REFUNDED** | PASS | SETTLED | Blocked retry under ABORT_FINAL; settled REFUNDED via EIP-712 + EthereumNonCommitAttestation. |
| 12. Polygon PoS Reorg Before K_POL Finality | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Held during unfinalized Polygon fork (HOLD_REVIEW), dropped reorged ESCROW_FUNDED, settled PAID. |
| 12. Polygon PoS Reorg Before K_POL Finality | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Polygon PoS reorg + prospective revocation broke Policy B (refunded REFUNDED after canonical ETH commit, S3 violated!). |
| 12. Polygon PoS Reorg Before K_POL Finality | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Held during unfinalized Polygon fork (HOLD_REVIEW), dropped reorged ESCROW_FUNDED, settled PAID. |
| 13. Pre-Commit ABORT_FINAL + Duplicate/Forged Replay | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | FAIL (S4_IssuerAuthorizationCompliance) | SETTLED | Policy A allowed commit and payout despite pre-commit abort & forged/duplicate replay (S4 violated). |
| 13. Pre-Commit ABORT_FINAL + Duplicate/Forged Replay | `POLICY_B_TRANSFER_RECHECK` | SELLER | **REFUNDED** | PASS | SETTLED | Rejected forged/duplicate pre-commit replays and settled idempotently to REFUNDED (post-terminal replay blocked). |
| 13. Pre-Commit ABORT_FINAL + Duplicate/Forged Replay | `POLICY_C_VERSIONED_EPOCH` | SELLER | **REFUNDED** | PASS | SETTLED | Rejected forged/duplicate pre-commit replays and settled idempotently to REFUNDED (post-terminal replay blocked). |
| 14. Late Post-Commit ABORT_FINAL & Duplicate Replay | `POLICY_A_ORDER_TIME` | BUYER | **PAID** | PASS | SETTLED | Ignored late post-commit abort & duplicate replays; single terminal PAID preserved (S1, S3). |
| 14. Late Post-Commit ABORT_FINAL & Duplicate Replay | `POLICY_B_TRANSFER_RECHECK` | BUYER | **REFUNDED** | FAIL (S3_NoRefundAfterOwnershipTransfer) | SETTLED | Policy B triggered S3 split-brain refund under late post-commit ABORT_FINAL + duplicate replays. |
| 14. Late Post-Commit ABORT_FINAL & Duplicate Replay | `POLICY_C_VERSIONED_EPOCH` | BUYER | **PAID** | PASS | SETTLED | Ignored late post-commit abort & duplicate replays; single terminal PAID preserved (S1, S3). |

## 2. Live EVM Gas Profile (Ethereum + Polygon PoS)

| Policy | Scenario | Ethereum Gas | Polygon PoS Gas | Total Gas |
|---|---|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | Happy Path (Guard Relayed) | 504794 | 429591 | 934385 |
| `POLICY_B_TRANSFER_RECHECK` | Happy Path (Guard Relayed) | 538891 | 429603 | 968494 |
| `POLICY_C_VERSIONED_EPOCH` | Happy Path (Guard Relayed) | 556234 | 429591 | 985825 |
| `POLICY_C_VERSIONED_EPOCH` | Happy Path (EIP-712 + Attestation Proof) | 556234 | 620492 | 1176726 |
| `POLICY_B_TRANSFER_RECHECK` | Mid-Flight Revocation -> Refund (Guard Relayed) | 328616 | 414752 | 743368 |
| `POLICY_C_VERSIONED_EPOCH` | Mid-Flight Revocation -> ABORT_FINAL (Guard Relayed) | 383307 | 414752 | 798059 |
| `POLICY_C_VERSIONED_EPOCH` | Mid-Flight Revocation -> ABORT_FINAL (EIP-712 Proof) | 383307 | 602238 | 985545 |

## 3. E1 Monte-Carlo Adversarial Fault Injection (1,000 Trials / Protocol)

| Protocol | Safety Pass [95% Wilson CI] | S2 Viol. | S3 Viol. | S4 Viol. | L1 Settled | Mean ± 95% CI (s) | p95 (s) |
|---|---:|---:|---:|---:|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | 59.2% [56.1, 62.2] | 20.1% | 0.0% | 26.3% | 100.0% | 38.09 ± 0.74 | 63.05 |
| `POLICY_B_TRANSFER_RECHECK` | 61.3% [58.2, 64.3] | 9.7% | 29.0% | 0.0% | 100.0% | 51.04 ± 1.75 | 114.01 |
| `HTLC_ATOMIC_SWAP` | 53.0% [49.9, 56.1] | 29.4% | 17.6% | 0.0% | 100.0% | 82.07 ± 4.57 | 240 |
| `POLICY_C_VERSIONED_EPOCH` | 100.0% [99.6, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 190.49 ± 1.98 | 256.19 |

### 3b. E1 RQ3 Timing-Phase Stratification (Per-Phase Safety, Violations, and Latency)

| Protocol | Phase | Trials | Safety Pass [95% Wilson CI] | S2 Viol. | S3 Viol. | S4 Viol. | Settled | Mean ± 95% CI (s) | p95 (s) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | `NONE` | 343 | 79.9% [75.3, 83.8] | 20.1% | 0.0% | 0.0% | 100.0% | 37.63 ± 1.24 | 62.72 |
| `POLICY_A_ORDER_TIME` | `PRE_COMMIT` | 263 | 0.0% [0.0, 1.4] | 21.3% | 0.0% | 100.0% | 100.0% | 36.92 ± 1.35 | 60.75 |
| `POLICY_A_ORDER_TIME` | `UNFINALIZED` | 174 | 79.9% [73.3, 85.2] | 20.1% | 0.0% | 0.0% | 100.0% | 39 ± 1.8 | 63.05 |
| `POLICY_A_ORDER_TIME` | `POST_FINALITY` | 220 | 81.4% [75.7, 86.0] | 18.6% | 0.0% | 0.0% | 100.0% | 39.51 ± 1.73 | 63.66 |
| `POLICY_B_TRANSFER_RECHECK` | `NONE` | 357 | 83.2% [79.0, 86.7] | 16.8% | 0.0% | 0.0% | 100.0% | 38.36 ± 1.26 | 63.77 |
| `POLICY_B_TRANSFER_RECHECK` | `PRE_COMMIT` | 290 | 100.0% [98.7, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 82.41 ± 3.69 | 134.82 |
| `POLICY_B_TRANSFER_RECHECK` | `UNFINALIZED` | 158 | 8.2% [4.9, 13.6] | 10.8% | 81.0% | 0.0% | 100.0% | 38.26 ± 1.89 | 63.82 |
| `POLICY_B_TRANSFER_RECHECK` | `POST_FINALITY` | 195 | 6.7% [3.9, 11.1] | 10.3% | 83.1% | 0.0% | 100.0% | 37.96 ± 1.66 | 61.05 |
| `HTLC_ATOMIC_SWAP` | `NONE` | 338 | 78.1% [73.4, 82.2] | 0.0% | 21.9% | 0.0% | 100.0% | 90.1 ± 8.54 | 240 |
| `HTLC_ATOMIC_SWAP` | `PRE_COMMIT` | 294 | 0.0% [0.0, 1.3] | 100.0% | 0.0% | 0.0% | 100.0% | 50.34 ± 1.42 | 75.2 |
| `HTLC_ATOMIC_SWAP` | `UNFINALIZED` | 167 | 69.5% [62.1, 75.9] | 0.0% | 30.5% | 0.0% | 100.0% | 105.55 ± 13.61 | 240 |
| `HTLC_ATOMIC_SWAP` | `POST_FINALITY` | 201 | 74.6% [68.2, 80.1] | 0.0% | 25.4% | 0.0% | 100.0% | 95.47 ± 11.74 | 240 |
| `POLICY_C_VERSIONED_EPOCH` | `NONE` | 372 | 100.0% [99.0, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 176.2 ± 1.92 | 211.66 |
| `POLICY_C_VERSIONED_EPOCH` | `PRE_COMMIT` | 278 | 100.0% [98.6, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 221.85 ± 3.61 | 276.75 |
| `POLICY_C_VERSIONED_EPOCH` | `UNFINALIZED` | 153 | 100.0% [97.5, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 185.38 ± 5.29 | 257.66 |
| `POLICY_C_VERSIONED_EPOCH` | `POST_FINALITY` | 197 | 100.0% [98.1, 100.0] | 0.0% | 0.0% | 0.0% | 100.0% | 177.16 ± 2.61 | 212.5 |

### 3c. E1 RQ4 Adversarial Channel-Fault Stratification (Separating S1, S2, S3)

| Protocol | Fault Class | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | Settled |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | `CLEAN_IN_ORDER` | 279 | 71.0% [65.4, 76.0] | 0.0% | 0.0% | 0.0% | 29.0% | 100.0% |
| `POLICY_A_ORDER_TIME` | `DELAYED_REORDERED` | 391 | 62.7% [57.8, 67.3] | 0.0% | 19.2% | 0.0% | 23.3% | 100.0% |
| `POLICY_A_ORDER_TIME` | `DUPLICATE_REPLAY` | 345 | 60.6% [55.3, 65.6] | 0.0% | 20.9% | 0.0% | 25.2% | 100.0% |
| `POLICY_A_ORDER_TIME` | `ETH_REORG` | 201 | 0.0% [0.0, 1.9] | 0.0% | 100.0% | 0.0% | 27.9% | 100.0% |
| `POLICY_A_ORDER_TIME` | `POLYGON_REORG` | 166 | 54.8% [47.2, 62.2] | 0.0% | 21.7% | 0.0% | 28.9% | 100.0% |
| `POLICY_B_TRANSFER_RECHECK` | `CLEAN_IN_ORDER` | 269 | 62.8% [56.9, 68.4] | 0.0% | 0.0% | 37.2% | 0.0% | 100.0% |
| `POLICY_B_TRANSFER_RECHECK` | `DELAYED_REORDERED` | 405 | 66.9% [62.2, 71.3] | 0.0% | 6.7% | 26.4% | 0.0% | 100.0% |
| `POLICY_B_TRANSFER_RECHECK` | `DUPLICATE_REPLAY` | 325 | 61.5% [56.1, 66.7] | 0.0% | 8.0% | 30.5% | 0.0% | 100.0% |
| `POLICY_B_TRANSFER_RECHECK` | `ETH_REORG` | 180 | 46.1% [39.0, 53.4] | 0.0% | 53.9% | 0.0% | 0.0% | 100.0% |
| `POLICY_B_TRANSFER_RECHECK` | `POLYGON_REORG` | 146 | 60.3% [52.2, 67.8] | 0.0% | 11.0% | 28.8% | 0.0% | 100.0% |
| `HTLC_ATOMIC_SWAP` | `CLEAN_IN_ORDER` | 257 | 70.0% [64.2, 75.3] | 0.0% | 30.0% | 0.0% | 0.0% | 100.0% |
| `HTLC_ATOMIC_SWAP` | `DELAYED_REORDERED` | 423 | 32.9% [28.6, 37.5] | 37.6% | 29.5% | 37.6% | 0.0% | 100.0% |
| `HTLC_ATOMIC_SWAP` | `DUPLICATE_REPLAY` | 364 | 53.6% [48.4, 58.6] | 17.9% | 28.6% | 17.9% | 0.0% | 100.0% |
| `HTLC_ATOMIC_SWAP` | `ETH_REORG` | 207 | 51.2% [44.4, 57.9] | 16.4% | 32.4% | 16.4% | 0.0% | 100.0% |
| `HTLC_ATOMIC_SWAP` | `POLYGON_REORG` | 143 | 37.1% [29.6, 45.2] | 37.8% | 25.2% | 37.8% | 0.0% | 100.0% |
| `POLICY_C_VERSIONED_EPOCH` | `CLEAN_IN_ORDER` | 278 | 100.0% [98.6, 100.0] | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `POLICY_C_VERSIONED_EPOCH` | `DELAYED_REORDERED` | 398 | 100.0% [99.0, 100.0] | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `POLICY_C_VERSIONED_EPOCH` | `DUPLICATE_REPLAY` | 371 | 100.0% [99.0, 100.0] | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `POLICY_C_VERSIONED_EPOCH` | `ETH_REORG` | 201 | 100.0% [98.1, 100.0] | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| `POLICY_C_VERSIONED_EPOCH` | `POLYGON_REORG` | 140 | 100.0% [97.3, 100.0] | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |


| Scenario | Protocol | Safety | Violated Invariant | Explanation |
|---|---|---|---|---|
| Normal Settlement (No Revocation) | `HTLC_ATOMIC_SWAP` | PASS | - | Seller reveals hashlock preimage x on Polygon PoS, buyer claims fund share with x on Ethereum before timelock. |
| Mid-Flight Eligibility Revocation (Preimage Revealed on Polygon) | `HTLC_ATOMIC_SWAP` | FAIL | S2_NoPayWithoutFinalValidCommit | Seller claims USDC on Polygon PoS by revealing preimage x, but Ethereum RWA transfer compliance rejects the revoked buyer -> seller keeps USDC AND shares (broken DvP atomicity). |
| Mid-Flight Eligibility Revocation (Preimage Claimed on Ethereum Without Policy Lock) | `HTLC_ATOMIC_SWAP` | FAIL | S4_IssuerAuthorizationCompliance | If Ethereum HTLC ignores mid-flight issuer revocation to preserve hashlock liveness, revoked buyer receives regulated RWA shares (regulatory violation S4). |
| Timelock Expiry During Hold / Congestion After Share Claim | `HTLC_ATOMIC_SWAP` | FAIL | S3_NoRefundAfterOwnershipTransfer | Asynchronous issuer review/congestion pushes Polygon claim past timelock T_lock; buyer refunds USDC after already claiming shares on Ethereum. |
| All Adversarial Regimes (Mid-Flight Revocation, Post-Commit, Reorg, Hold) | `POLICY_C_VERSIONED_EPOCH` | PASS | - | Finality-aware monitor + (tradeId, authorityEpoch) decision records + proof-verified escrow decouple compliance holds from hashlock race conditions (satisfies S1-S5 & L1). |

## 5. E5 Live Dual-EVM Property-Based Fuzzing (180 Traces, 6 Parallel Workers, 54443 ms)

| Policy | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Reorgs | Forged Rej. | TLA+ Conformant |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `POLICY_A_ORDER_TIME` | 60 | 51.7% [39.3, 63.8] | 0 | 21 | 0 | 9 | 0 | 14 | 19 | PASS |
| `POLICY_B_TRANSFER_RECHECK` | 60 | 45.0% [33.1, 57.5] | 0 | 26 | 7 | 4 | 0 | 12 | 12 | PASS |
| `POLICY_C_VERSIONED_EPOCH` | 60 | 100.0% [94.0, 100.0] | 0 | 0 | 0 | 0 | 0 | 16 | 18 | PASS |

### 5b. E5 RQ3 Timing-Phase Stratification (Live Dual-EVM Fuzzing Per Phase)

| Policy | Phase | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Reorgs | Settled | Safe Hold |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | `NONE` | 20 | 55.0% [34.2, 74.2] | 0 | 9 | 0 | 0 | 0 | 7 | 20 | 0 |
| `POLICY_A_ORDER_TIME` | `PRE_COMMIT` | 15 | 46.7% [24.8, 69.9] | 0 | 0 | 0 | 8 | 0 | 0 | 15 | 0 |
| `POLICY_A_ORDER_TIME` | `UNFINALIZED_WINDOW` | 16 | 43.8% [23.1, 66.8] | 0 | 9 | 0 | 1 | 0 | 4 | 13 | 3 |
| `POLICY_A_ORDER_TIME` | `POST_COMMIT` | 9 | 66.7% [35.4, 87.9] | 0 | 3 | 0 | 0 | 0 | 3 | 9 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `NONE` | 16 | 43.8% [23.1, 66.8] | 0 | 9 | 0 | 0 | 0 | 5 | 16 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `PRE_COMMIT` | 20 | 100.0% [83.9, 100.0] | 0 | 0 | 0 | 0 | 0 | 0 | 20 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `UNFINALIZED_WINDOW` | 9 | 0.0% [0.0, 29.9] | 0 | 8 | 1 | 4 | 0 | 4 | 9 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `POST_COMMIT` | 15 | 0.0% [0.0, 20.4] | 0 | 9 | 6 | 0 | 0 | 3 | 15 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `NONE` | 15 | 100.0% [79.6, 100.0] | 0 | 0 | 0 | 0 | 0 | 6 | 15 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `PRE_COMMIT` | 22 | 100.0% [85.1, 100.0] | 0 | 0 | 0 | 0 | 0 | 0 | 16 | 6 |
| `POLICY_C_VERSIONED_EPOCH` | `UNFINALIZED_WINDOW` | 13 | 100.0% [77.2, 100.0] | 0 | 0 | 0 | 0 | 0 | 5 | 13 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `POST_COMMIT` | 10 | 100.0% [72.3, 100.0] | 0 | 0 | 0 | 0 | 0 | 5 | 10 | 0 |


### 5c. E5 RQ4 Adversarial Channel-Fault Stratification (Live Dual-EVM Fuzzing Per Fault Class)

| Policy | Fault Class | Trials | Safety Pass [95% Wilson CI] | S1 | S2 | S3 | S4 | S5 | Settled | Safe Hold |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `POLICY_A_ORDER_TIME` | `CLEAN_IN_ORDER` | 15 | 26.7% [10.9, 51.9] | 0 | 8 | 0 | 3 | 0 | 15 | 0 |
| `POLICY_A_ORDER_TIME` | `DELAYED_REORDERED` | 11 | 100.0% [74.1, 100.0] | 0 | 0 | 0 | 0 | 0 | 11 | 0 |
| `POLICY_A_ORDER_TIME` | `DUPLICATE_REPLAY` | 27 | 48.1% [30.7, 66.0] | 0 | 11 | 0 | 4 | 0 | 26 | 1 |
| `POLICY_A_ORDER_TIME` | `ETH_REORG` | 14 | 57.1% [32.6, 78.6] | 0 | 6 | 0 | 1 | 0 | 11 | 3 |
| `POLICY_A_ORDER_TIME` | `POLYGON_REORG` | 21 | 71.4% [50.0, 86.2] | 0 | 3 | 0 | 3 | 0 | 19 | 2 |
| `POLICY_B_TRANSFER_RECHECK` | `CLEAN_IN_ORDER` | 18 | 72.2% [49.1, 87.5] | 0 | 5 | 0 | 0 | 0 | 18 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `DELAYED_REORDERED` | 8 | 50.0% [21.5, 78.5] | 0 | 0 | 4 | 0 | 0 | 8 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `DUPLICATE_REPLAY` | 30 | 33.3% [19.2, 51.2] | 0 | 14 | 6 | 2 | 0 | 30 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `ETH_REORG` | 12 | 16.7% [4.7, 44.8] | 0 | 10 | 0 | 4 | 0 | 12 | 0 |
| `POLICY_B_TRANSFER_RECHECK` | `POLYGON_REORG` | 16 | 31.3% [14.2, 55.6] | 0 | 9 | 2 | 2 | 0 | 16 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `CLEAN_IN_ORDER` | 16 | 100.0% [80.6, 100.0] | 0 | 0 | 0 | 0 | 0 | 14 | 2 |
| `POLICY_C_VERSIONED_EPOCH` | `DELAYED_REORDERED` | 5 | 100.0% [56.5, 100.0] | 0 | 0 | 0 | 0 | 0 | 5 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `DUPLICATE_REPLAY` | 34 | 100.0% [89.8, 100.0] | 0 | 0 | 0 | 0 | 0 | 31 | 3 |
| `POLICY_C_VERSIONED_EPOCH` | `ETH_REORG` | 16 | 100.0% [80.6, 100.0] | 0 | 0 | 0 | 0 | 0 | 16 | 0 |
| `POLICY_C_VERSIONED_EPOCH` | `POLYGON_REORG` | 11 | 100.0% [74.1, 100.0] | 0 | 0 | 0 | 0 | 0 | 10 | 1 |

## 6. E6 Empirically Calibrated Sepolia ↔ Polygon Amoy Regimes (Measured 2026-12-02T19:09:50.342Z)

- **Sepolia**: block time `14.4s ± 6.499s`, `safe` lag `41` blocks (`552s`), `finalized` lag `70` blocks (`924s`).
- **Polygon Amoy**: Bor block time `1s`, Bor finalized lag `2` blocks, L1 `RootChainProxy` checkpoint lag `2625` blocks (mean interval `782.4s`).

| Regime | k_ETH | k_POL | Policy C Safety | Policy B Safety | Policy C Mean (s) | Policy C p95 (s) |
|---|---:|---:|---:|---:|---:|---:|
| `LOCAL_DEV_SIM` | 3 | 3 | 97.6% | 59.8% | 73.11 | 140.66 |
| `SEPOLIA_SAFE_AMOY_BOR` | 41 | 2 | 100.0% | 57.6% | 638.17 | 1093.78 |
| `SEPOLIA_FINALIZED_AMOY_BOR` | 70 | 2 | 100.0% | 57.6% | 1061.22 | 1833.91 |
| `SEPOLIA_FINALIZED_AMOY_ROOTCHAIN` | 70 | 2625 | 100.0% | 57.6% | 3687.31 | 4951.37 |

## 7. E7 Threshold Quorum Scaling (t-of-n, n ∈ {1, 3, 5, 7})

| Model | Quorum | Setup Gas | Pay Gas | Refund Gas | ΔGas / Added Sig | Liveness (10% crash) | Liveness (20% crash) | Byz. Safety (15% corrupt) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `MAJORITY_CFT` | 1-of-1 | 132632 | 275096 | 274781 | - | 90.2% | 80.5% | 84.5% |
| `MAJORITY_CFT` | 2-of-3 | 276104 | 290304 | 289969 | 7604 | 97.2% | 89.9% | 94.5% |
| `MAJORITY_CFT` | 3-of-5 | 306124 | 305508 | 305181 | 7602 | 99.2% | 94.4% | 97.5% |
| `MAJORITY_CFT` | 4-of-7 | 336120 | 320761 | 320422 | 7627 | 99.6% | 97.3% | 99.2% |
| `BFT_SUPERMAJORITY` | 3-of-3 | 196119 | 305484 | 305209 | - | 74.1% | 52.1% | 99.8% |
| `BFT_SUPERMAJORITY` | 4-of-5 | 306124 | 320733 | 320462 | 7625 | 91.8% | 74.7% | 99.7% |
| `BFT_SUPERMAJORITY` | 5-of-7 | 336120 | 335989 | 335682 | 7628 | 97.4% | 85.4% | 100.0% |

## 8. E8 Multi-Policy Hold-Timeout Escalation, Inventory Contention, & RQ5 Bound Scenarios (Timeout = 20 Blocks)

| Regime | Protocol | Trades | Paid | Refunded | Pre-Esc. Lock | Forever Lock | MPT Recov. | Safety | Notes |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| SILENT_PRE_COMMIT | `POLICY_A_ORDER_TIME` | 1 | 1 | 0 | 0 | 0 | 0 | FAIL (S4_IssuerAuthorizationCompliance) | Order-time Policy A committed & settled PAID despite pre-commit revocation (S4 violated). |
| SILENT_PRE_COMMIT | `POLICY_B_TRANSFER_RECHECK` | 1 | 0 | 1 | 0 | 0 | 0 | PASS | Blocked unapproved commit; timeout sweep expired L1 order + settled REFUNDED safely. |
| SILENT_PRE_COMMIT | `POLICY_C_VERSIONED_EPOCH` | 1 | 0 | 1 | 1 | 0 | 1 | PASS | Blocked unapproved commit; timeout sweep expired L1 order + settled REFUNDED safely. |
| SILENT_PRE_COMMIT | `HTLC_ATOMIC_SWAP` | 1 | 1 | 0 | 1 | 0 | 0 | FAIL (S2_NoPayWithoutFinalValidCommit) | Seller claimed hashlock preimage on Polygon while L1 compliance blocked share transfer (S2 violated). |
| SILENT_POST_COMMIT_REVOKED | `POLICY_A_ORDER_TIME` | 1 | 1 | 0 | 0 | 0 | 0 | PASS | Held safely during silent issuer window, then recovered PAID to seller via L1 MPT commit proof. |
| SILENT_POST_COMMIT_REVOKED | `POLICY_B_TRANSFER_RECHECK` | 1 | 0 | 1 | 0 | 0 | 0 | FAIL (S3_NoRefundAfterOwnershipTransfer) | Policy B re-checked live eligibility & refunded USDC after L1 share ownership transfer (S3 violated!). |
| SILENT_POST_COMMIT_REVOKED | `POLICY_C_VERSIONED_EPOCH` | 1 | 1 | 0 | 0 | 0 | 0 | PASS | Held safely during silent issuer window, then recovered PAID to seller via L1 MPT commit proof. |
| SILENT_POST_COMMIT_REVOKED | `HTLC_ATOMIC_SWAP` | 1 | 0 | 1 | 1 | 0 | 0 | FAIL (S1_NoDoublePayment, S3_NoRefundAfterOwnershipTransfer) | Silent/delayed issuer pushed claim past Polygon HTLC timelock after buyer claimed L1 shares (S1, S3 violated). |
| MULTI_BUYER_CONTENTION | `POLICY_A_ORDER_TIME` | 4 | 2 | 2 | 2 | 0 | 2 | PASS | Settled 2 PAID (700 tUSTB); expired L1 orders & recovered 2 REFUNDED (POL_A MPT/L1 expiry). |
| MULTI_BUYER_CONTENTION | `POLICY_B_TRANSFER_RECHECK` | 4 | 2 | 2 | 2 | 0 | 2 | PASS | Settled 2 PAID (700 tUSTB); expired L1 orders & recovered 2 REFUNDED (POL_B MPT/L1 expiry). |
| MULTI_BUYER_CONTENTION | `POLICY_C_VERSIONED_EPOCH` | 4 | 2 | 2 | 2 | 0 | 2 | PASS | Settled 2 PAID (700 tUSTB); expired L1 orders & recovered 2 REFUNDED (POL_C MPT/L1 expiry). |
| ATOMIC_RESERVATION | `POLICY_A_ORDER_TIME` | 3 | 2 | 1 | 1 | 0 | 1 | PASS | Reservation rejected oversell (POL_A); aborted Trade 1 stalled pre-timeout & recovered via cross-policy MPT timeout. |
| ATOMIC_RESERVATION | `POLICY_B_TRANSFER_RECHECK` | 3 | 2 | 1 | 0 | 0 | 0 | PASS | Reservation rejected oversell before escrow lock (POL_B); abort released 350 tUSTB for Buyer 3. |
| ATOMIC_RESERVATION | `POLICY_C_VERSIONED_EPOCH` | 3 | 2 | 1 | 0 | 0 | 0 | PASS | Reservation rejected oversell before escrow lock (POL_C); abort released 350 tUSTB for Buyer 3. |
| PREMATURE_TIMEOUT_VS_FINALITY | `POLICY_A_ORDER_TIME` | 1 | 0 | 1 | 0 | 0 | 0 | FAIL (S3_NoRefundAfterOwnershipTransfer) | Uncoordinated timeout at T_hold=4 <= k_ETH+k_POL refunded USDC despite unfinalized L1 commit (S3 violated!). |
| PREMATURE_TIMEOUT_VS_FINALITY | `POLICY_B_TRANSFER_RECHECK` | 1 | 0 | 1 | 0 | 0 | 0 | FAIL (S3_NoRefundAfterOwnershipTransfer) | Uncoordinated timeout at T_hold=4 <= k_ETH+k_POL refunded USDC despite unfinalized L1 commit (S3 violated!). |
| PREMATURE_TIMEOUT_VS_FINALITY | `POLICY_C_VERSIONED_EPOCH` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Policy C _requireL1Finalized blocked premature T_hold=4 exclusion refund and settled PAID once finalized. |
| PREMATURE_TIMEOUT_VS_FINALITY | `HTLC_ATOMIC_SWAP` | 1 | 0 | 1 | 1 | 0 | 0 | FAIL (S1_NoDoublePayment, S3_NoRefundAfterOwnershipTransfer) | HTLC timelock T_hold=4 <= k_ETH+k_POL expired while L1 share commit confirmed canonically (S1, S3 violated). |
| RELAYER_CRASH_LOCKUP | `POLICY_A_ORDER_TIME` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Guard offline: single-guard & Policy-C-gated proof locked HELD pre-timeout; cross-policy MPT timeout unlocked PAID. |
| RELAYER_CRASH_LOCKUP | `POLICY_B_TRANSFER_RECHECK` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Guard offline: single-guard & Policy-C-gated proof locked HELD pre-timeout; cross-policy MPT timeout unlocked PAID. |
| RELAYER_CRASH_LOCKUP | `POLICY_C_VERSIONED_EPOCH` | 1 | 1 | 0 | 0 | 0 | 0 | PASS | Guard offline: unprivileged caller settled PAID immediately pre-timeout via paySellerWithMptProof. |
| RELAYER_CRASH_LOCKUP | `HTLC_ATOMIC_SWAP` | 1 | 0 | 1 | 1 | 0 | 0 | FAIL (S1_NoDoublePayment, S3_NoRefundAfterOwnershipTransfer) | Relayer crash delayed secret delivery past HTLC timelock after L1 claim (S1, S3 violated). |
| MESSAGE_DROP_RECOVERY | `POLICY_A_ORDER_TIME` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Off-chain L1 messages dropped -> Guard stalled pre-timeout; cross-policy MPT timeout recovered PAID. |
| MESSAGE_DROP_RECOVERY | `POLICY_B_TRANSFER_RECHECK` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Off-chain L1 messages dropped -> Guard stalled pre-timeout; cross-policy MPT timeout recovered PAID. |
| MESSAGE_DROP_RECOVERY | `POLICY_C_VERSIONED_EPOCH` | 1 | 1 | 0 | 1 | 0 | 1 | PASS | Off-chain L1 messages dropped -> held safely, then settled PAID directly via on-chain L1 MPT proof. |
| MESSAGE_DROP_RECOVERY | `HTLC_ATOMIC_SWAP` | 1 | 0 | 1 | 1 | 0 | 0 | FAIL (S1_NoDoublePayment, S3_NoRefundAfterOwnershipTransfer) | Dropped hashlock preimage relay caused timelock expiry split-brain (S1, S3 violated). |

### 8b. E3 Multi-Policy Silent-Issuer & Mean-Delay Liveness Sweep (T_hold = 20 Blocks)

| Silent / Delay (blk) | Protocol | Pre-Esc. Safety [95% CI] | Pre-Esc. Settled | Native Post-Esc. (Live / Safe) | MPT Post-Esc. | Mean Dur. (s) |
|---|---|---:|---:|---:|---:|---:|
| 0% / 3 | `POLICY_A_ORDER_TIME` | 55.0% [50.6, 59.3] | 100.0% | 100.0% / 55.0% | 100.0% | 38.16 ± 1.08 |
| 0% / 3 | `POLICY_B_TRANSFER_RECHECK` | 59.0% [54.6, 63.2] | 100.0% | 100.0% / 59.0% | 100.0% | 43.39 ± 1.64 |
| 0% / 3 | `HTLC_ATOMIC_SWAP` | 57.0% [52.6, 61.3] | 95.6% | 100.0% / 52.6% | 100.0% | 86.98 ± 6.81 |
| 0% / 3 | `POLICY_C_VERSIONED_EPOCH` | 100.0% [99.2, 100.0] | 95.6% | 100.0% / 100.0% | 100.0% | 188.67 ± 2.63 |
| 5% / 6 | `POLICY_A_ORDER_TIME` | 58.2% [53.8, 62.4] | 92.4% | 92.4% / 58.2% | 100.0% | 54.05 ± 4.8 |
| 5% / 6 | `POLICY_B_TRANSFER_RECHECK` | 63.0% [58.7, 67.1] | 93.8% | 94.0% / 62.8% | 100.0% | 67.33 ± 5.33 |
| 5% / 6 | `HTLC_ATOMIC_SWAP` | 60.6% [56.3, 64.8] | 90.6% | 100.0% / 53.6% | 100.0% | 94.38 ± 7.27 |
| 5% / 6 | `POLICY_C_VERSIONED_EPOCH` | 100.0% [99.2, 100.0] | 86.2% | 100.0% / 100.0% | 100.0% | 198.59 ± 3.65 |
| 15% / 10 | `POLICY_A_ORDER_TIME` | 68.8% [64.6, 72.7] | 73.8% | 73.8% / 68.8% | 100.0% | 90.82 ± 7.85 |
| 15% / 10 | `POLICY_B_TRANSFER_RECHECK` | 72.2% [68.1, 75.9] | 75.8% | 76.4% / 71.6% | 100.0% | 105.85 ± 7.86 |
| 15% / 10 | `HTLC_ATOMIC_SWAP` | 59.0% [54.6, 63.2] | 79.6% | 100.0% / 44.2% | 100.0% | 122.24 ± 8.26 |
| 15% / 10 | `POLICY_C_VERSIONED_EPOCH` | 100.0% [99.2, 100.0] | 70.2% | 100.0% / 100.0% | 100.0% | 212.46 ± 4.4 |
| 30% / 15 | `POLICY_A_ORDER_TIME` | 78.8% [75.0, 82.2] | 53.0% | 53.8% / 78.0% | 100.0% | 133.11 ± 8.86 |
| 30% / 15 | `POLICY_B_TRANSFER_RECHECK` | 81.2% [77.5, 84.4] | 46.4% | 47.0% / 80.6% | 100.0% | 161.45 ± 8.26 |
| 30% / 15 | `HTLC_ATOMIC_SWAP` | 66.2% [61.9, 70.2] | 59.8% | 100.0% / 37.6% | 100.0% | 157.25 ± 8.35 |
| 30% / 15 | `POLICY_C_VERSIONED_EPOCH` | 100.0% [99.2, 100.0] | 51.2% | 100.0% / 100.0% | 100.0% | 220.32 ± 3.88 |

### 8c. E3b RQ5 Chain & Messaging Bound Sweeps (Timeout vs Finality Lag, Message Drop, Relayer Crash)

| Axis | Protocol | Param | Value | Pre-Esc. Settled | Within T_hold | Native Post (Live / Safe) | MPT Post | Defer |
|---|---|---|---|---:|---:|---:|---:|---:|
| `TIMEOUT_VS_FINALITY` | `POLICY_A_ORDER_TIME` | `holdTimeoutBlocks` | 6 | 37.8% | 0.0% | 75.8% / 24.2% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_B_TRANSFER_RECHECK` | `holdTimeoutBlocks` | 6 | 39.6% | 14.8% | 74.6% / 34.8% | 100.0% | 76.6% |
| `TIMEOUT_VS_FINALITY` | `HTLC_ATOMIC_SWAP` | `holdTimeoutBlocks` | 6 | 20.2% | 100.0% | 100.0% / 13.2% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_C_VERSIONED_EPOCH` | `holdTimeoutBlocks` | 6 | 0.0% | 0.0% | 100.0% / 100.0% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_A_ORDER_TIME` | `holdTimeoutBlocks` | 12 | 63.0% | 0.0% | 81.2% / 18.8% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_B_TRANSFER_RECHECK` | `holdTimeoutBlocks` | 12 | 59.4% | 19.8% | 81.2% / 35.0% | 100.0% | 65.0% |
| `TIMEOUT_VS_FINALITY` | `HTLC_ATOMIC_SWAP` | `holdTimeoutBlocks` | 12 | 28.2% | 100.0% | 100.0% / 9.6% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_C_VERSIONED_EPOCH` | `holdTimeoutBlocks` | 12 | 0.0% | 0.0% | 100.0% / 100.0% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_A_ORDER_TIME` | `holdTimeoutBlocks` | 18 | 72.8% | 0.0% | 81.4% / 18.6% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_B_TRANSFER_RECHECK` | `holdTimeoutBlocks` | 18 | 71.4% | 23.2% | 80.0% / 37.8% | 100.0% | 60.0% |
| `TIMEOUT_VS_FINALITY` | `HTLC_ATOMIC_SWAP` | `holdTimeoutBlocks` | 18 | 31.0% | 100.0% | 100.0% / 6.0% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_C_VERSIONED_EPOCH` | `holdTimeoutBlocks` | 18 | 0.0% | 0.0% | 100.0% / 100.0% | 100.0% | 100.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_A_ORDER_TIME` | `holdTimeoutBlocks` | 24 | 78.0% | 100.0% | 78.0% / 68.8% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_B_TRANSFER_RECHECK` | `holdTimeoutBlocks` | 24 | 76.2% | 100.0% | 76.2% / 73.2% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `HTLC_ATOMIC_SWAP` | `holdTimeoutBlocks` | 24 | 82.2% | 100.0% | 100.0% / 54.2% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_C_VERSIONED_EPOCH` | `holdTimeoutBlocks` | 24 | 80.6% | 80.6% | 100.0% / 100.0% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_A_ORDER_TIME` | `holdTimeoutBlocks` | 36 | 82.4% | 100.0% | 82.4% / 69.2% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_B_TRANSFER_RECHECK` | `holdTimeoutBlocks` | 36 | 86.4% | 100.0% | 86.4% / 69.8% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `HTLC_ATOMIC_SWAP` | `holdTimeoutBlocks` | 36 | 84.8% | 100.0% | 100.0% / 55.4% | 100.0% | 0.0% |
| `TIMEOUT_VS_FINALITY` | `POLICY_C_VERSIONED_EPOCH` | `holdTimeoutBlocks` | 36 | 84.8% | 84.8% | 100.0% / 100.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_A_ORDER_TIME` | `messageDropProbability` | 0 | 90.0% | 99.8% | 90.0% / 69.4% | 100.0% | 0.2% |
| `MESSAGE_DROP` | `POLICY_B_TRANSFER_RECHECK` | `messageDropProbability` | 0 | 89.6% | 100.0% | 89.6% / 65.6% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `HTLC_ATOMIC_SWAP` | `messageDropProbability` | 0 | 90.0% | 100.0% | 100.0% / 59.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_C_VERSIONED_EPOCH` | `messageDropProbability` | 0 | 92.0% | 92.0% | 100.0% / 100.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_A_ORDER_TIME` | `messageDropProbability` | 0.05 | 83.0% | 100.0% | 83.0% / 72.4% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_B_TRANSFER_RECHECK` | `messageDropProbability` | 0.05 | 87.8% | 100.0% | 87.8% / 73.8% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `HTLC_ATOMIC_SWAP` | `messageDropProbability` | 0.05 | 86.2% | 100.0% | 100.0% / 55.8% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_C_VERSIONED_EPOCH` | `messageDropProbability` | 0.05 | 85.6% | 91.2% | 100.0% / 100.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_A_ORDER_TIME` | `messageDropProbability` | 0.15 | 73.0% | 100.0% | 73.0% / 73.8% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_B_TRANSFER_RECHECK` | `messageDropProbability` | 0.15 | 77.2% | 100.0% | 77.2% / 72.2% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `HTLC_ATOMIC_SWAP` | `messageDropProbability` | 0.15 | 77.0% | 100.0% | 100.0% / 49.2% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_C_VERSIONED_EPOCH` | `messageDropProbability` | 0.15 | 76.0% | 91.0% | 100.0% / 100.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_A_ORDER_TIME` | `messageDropProbability` | 0.3 | 63.0% | 99.8% | 63.0% / 73.6% | 100.0% | 0.2% |
| `MESSAGE_DROP` | `POLICY_B_TRANSFER_RECHECK` | `messageDropProbability` | 0.3 | 62.0% | 100.0% | 62.0% / 80.0% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `HTLC_ATOMIC_SWAP` | `messageDropProbability` | 0.3 | 70.8% | 100.0% | 100.0% / 41.4% | 100.0% | 0.0% |
| `MESSAGE_DROP` | `POLICY_C_VERSIONED_EPOCH` | `messageDropProbability` | 0.3 | 65.0% | 87.2% | 100.0% / 100.0% | 100.0% | 0.2% |
| `RELAYER_CRASH` | `POLICY_A_ORDER_TIME` | `relayerCrashProbability` | 0 | 95.0% | 99.6% | 95.0% / 60.0% | 100.0% | 0.4% |
| `RELAYER_CRASH` | `POLICY_B_TRANSFER_RECHECK` | `relayerCrashProbability` | 0 | 94.0% | 100.0% | 94.0% / 69.2% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `HTLC_ATOMIC_SWAP` | `relayerCrashProbability` | 0 | 94.8% | 100.0% | 100.0% / 59.2% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_C_VERSIONED_EPOCH` | `relayerCrashProbability` | 0 | 95.0% | 95.0% | 100.0% / 100.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_A_ORDER_TIME` | `relayerCrashProbability` | 0.1 | 83.4% | 100.0% | 83.4% / 68.6% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_B_TRANSFER_RECHECK` | `relayerCrashProbability` | 0.1 | 86.8% | 100.0% | 86.8% / 68.4% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `HTLC_ATOMIC_SWAP` | `relayerCrashProbability` | 0.1 | 86.6% | 100.0% | 100.0% / 51.8% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_C_VERSIONED_EPOCH` | `relayerCrashProbability` | 0.1 | 93.0% | 93.0% | 100.0% / 100.0% | 100.0% | 0.2% |
| `RELAYER_CRASH` | `POLICY_A_ORDER_TIME` | `relayerCrashProbability` | 0.25 | 67.8% | 99.8% | 67.8% / 74.0% | 100.0% | 0.2% |
| `RELAYER_CRASH` | `POLICY_B_TRANSFER_RECHECK` | `relayerCrashProbability` | 0.25 | 74.4% | 99.8% | 74.4% / 72.6% | 100.0% | 0.2% |
| `RELAYER_CRASH` | `HTLC_ATOMIC_SWAP` | `relayerCrashProbability` | 0.25 | 75.4% | 100.0% | 100.0% / 51.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_C_VERSIONED_EPOCH` | `relayerCrashProbability` | 0.25 | 94.8% | 94.8% | 100.0% / 100.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_A_ORDER_TIME` | `relayerCrashProbability` | 0.5 | 46.8% | 100.0% | 46.8% / 80.2% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_B_TRANSFER_RECHECK` | `relayerCrashProbability` | 0.5 | 46.2% | 100.0% | 46.2% / 83.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `HTLC_ATOMIC_SWAP` | `relayerCrashProbability` | 0.5 | 56.4% | 100.0% | 100.0% / 45.6% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_C_VERSIONED_EPOCH` | `relayerCrashProbability` | 0.5 | 94.4% | 94.4% | 100.0% / 100.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_A_ORDER_TIME` | `relayerCrashProbability` | 1 | 0.0% | 100.0% | 0.0% / 100.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_B_TRANSFER_RECHECK` | `relayerCrashProbability` | 1 | 0.0% | 100.0% | 0.0% / 100.0% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `HTLC_ATOMIC_SWAP` | `relayerCrashProbability` | 1 | 16.0% | 100.0% | 100.0% / 19.2% | 100.0% | 0.0% |
| `RELAYER_CRASH` | `POLICY_C_VERSIONED_EPOCH` | `relayerCrashProbability` | 1 | 93.8% | 93.8% | 100.0% / 100.0% | 100.0% | 0.2% |

## 9. E9 Cross-Chain Commit Verification: L1 EIP-1186 MPT vs. BN254 ZK-SNARK vs. Witness Quorum (16 Seeded L1 Commits)

- **ZK Verifier Deployment**: `923255` gas (VK Setup: `733818` gas); Header Oracle: `2-of-3 Witness L1 StateRoot Oracle`.

| Mechanism | Trust Model | Header Sync Gas | Verify+Settle Gas | Total (1-tx) | Batch-16 Amortized | Calldata (B) | MPT Nodes (Acct/Slot) | Notes |
|---|---|---:|---:|---:|---:|---:|---|---|
| Off-Chain Guard Relayed | Single Trusted Guard EOAs | 0 | 248132 | 248132 | 248132 | 100 | - | No cryptographic L1 state verification on Polygon PoS. |
| Witness Quorum (1-of-1) | 1 Trusted Issuer + 1 Witness | 0 | 275064 | 275064 | 275064 | 644 | - | Live 1-of-1 dual ECDSA quorum verification. |
| Witness Quorum (2-of-3 CFT) | t=2/3 Issuer & Witness ECDSA | 0 | 290240 | 290240 | 290240 | 964 | - | Live 2-of-3 dual ECDSA quorum verification. |
| Witness Quorum (5-of-7 BFT) | t=5/7 Issuer & Witness ECDSA | 0 | 336041 | 336041 | 336041 | 1924 | - | Live 5-of-7 dual ECDSA quorum verification. |
| L1 EIP-1186 MPT Proof | Synced L1 stateRoot + Permissionless RLP Trie | 120161 | 773674 | 893835 | 781184 | 3908 | 3/8 | Live eth_getProof (3 acct + 4/4 storage RLP nodes after 16 commits). |
| L1 MPT Exclusion Refund | Custodian + L1 MPT Non-Inclusion | 120161 | 535807 | 655968 | 543317 | 2212 | 3/3 | Live eth_getProof non-inclusion proof confirming non-commit prior to refund. |
| BN254 ZK-SNARK Proof | Synced L1 stateRoot + Poseidon Root (Circom Groth16) | 145881 | 579390 | 725271 | 588508 | 676 | - | Compiled Circom 2 (l1_state_inclusion.circom) + snarkjs Groth16 depth-8 Poseidon inclusion over seeded L1 commit leaves verified via EIP-196/197 ecPairing. |
| Beacon ZK + L1 MPT | BN254 Sync-Committee + RLP Chain + MPT | 593784 | 710359 | 1304143 | 747471 | 3684 | 3/6 | Zero witness root trust: 512-validator PSE-PPoT BN254 Beacon ZK proof + 3 real L1 RLP headers decoded on-chain (K_ETH=3) + EIP-1186 MPT. |
| Mainnet BLS12-381 + MPT | EIP-2537 512 BLS12-381 + SSZ + RLP + MPT | 4777392 | 779687 | 5557079 | 1078274 | 4004 | 3/8 | Mainnet 512 BLS12-381 (EIP-2537 0x0c/0x0d/0x0f/0x11, 342/512 signers, 69476 B sync calldata) + SSZ + MPT. |

## 10. E10 Systematic RQ2 Evidence-Field Ablation Matrix (15 Cases: 2 Controls + 13 Ablations)

- **On-Chain Rejection Rate**: `13/13` (`100.0%`, 95% Wilson CI `[77.2%, 100.0%]`); **Runtime Safe Hold / S3 Preservation**: `13/13`; all escrow funds under ablated inputs stayed cleanly `HELD`.

| Case ID | Path | Falsified / Omitted RQ2 Requirement | On-Chain EVM Outcome (Reason) | Runtime Outcome (Rule) | Safety |
|---|---|---|---|---|---|
| `RQ2_CTRL_PAY_COMPLETE` | PAY | None (Complete Issuer + Witness + K_ETH) | **PAID** (`PAID`) | `PAY_SELLER` (`R-PAY-VERSIONED-COMMIT`) | PASS |
| `RQ2_CTRL_REFUND_COMPLETE` | REFUND | None (Complete ABORT + NonCommit + K_ETH) | **REFUNDED** (`REFUNDED`) | `REFUND_BUYER` (`R-REFUND-FINAL-ABORT`) | PASS |
| `RQ2_PAY_OMIT_WITNESS_ATTESTATION` | PAY | Omit witness EthereumCommitAttestation | REVERT / `HELD` (`Escrow: invalid sig length`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_FORGE_ISSUER_SIG` | PAY | Forged EIP-712 issuer decision sig | REVERT / `HELD` (`Escrow: invalid issuer sig`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_STALE_AUTHORITY_EPOCH` | PAY | Stale authorityEpoch < orderEpoch replay | REVERT / `HELD` (`Escrow: stale epoch`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_TAMPER_USDC_AMOUNT` | PAY | Tamper usdcAmount in EIP-712 digest | REVERT / `HELD` (`Escrow: invalid issuer sig`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_TAMPER_BUYER_ADDR` | PAY | Tamper buyer address in EIP-712 digest | REVERT / `HELD` (`Escrow: invalid issuer sig`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_TAMPER_TRADE_ID` | PAY | Replay EIP-712 digest with wrong tradeId | REVERT / `HELD` (`Escrow: invalid issuer sig`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_PAY_UNFINALIZED_L1_HEADER` | PAY | Unfinalized L1 header (depth 2 < K_ETH=3) | REVERT / `HELD` (`LightClient: chain shorter than K_ETH | EscrowL1BlockNotFinalized`) | `HOLD_REVIEW` (`R-HOLD-UNFUNDED-OR-UNFINALIZED`) | PASS |
| `RQ2_REFUND_OMIT_NONCOMMIT_ATTESTATION` | REFUND | Omit/forge witness non-commit attestation on abort | REVERT / `HELD` (`Escrow: invalid sig length`) | `PAY_SELLER` (`R-PAY-VERSIONED-COMMIT`) | PASS |
| `RQ2_REFUND_OMIT_MPT_EXCLUSION` | REFUND | Omit L1 MPT exclusion proof on timeout abort | REVERT / `HELD` (`MPT: empty proof`) | `PAY_SELLER` (`R-PAY-VERSIONED-COMMIT`) | PASS |
| `RQ2_REFUND_STALE_ABORT_EPOCH` | REFUND | Stale abortEpoch < orderEpoch on REFUND | REVERT / `HELD` (`Escrow: stale abortEpoch`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_REFUND_UNFINALIZED_CHECKED_BLOCK` | REFUND | Unfinalized L1 checkedBlock (< K_ETH=3) | REVERT / `HELD` (`EscrowL1BlockNotFinalized`) | `HOLD_REVIEW` (`R-HOLD-UNFUNDED-OR-UNFINALIZED`) | PASS |
| `RQ2_HOLD_ISSUER_HOLD_DECISION` | HOLD | Issuer decision=HOLD_REVIEW (0) submitted for PAY | REVERT / `HELD` (`Escrow: invalid issuer sig`) | `HOLD_REVIEW` (`R-HOLD-UNRESOLVED`) | PASS |
| `RQ2_HOLD_PREMATURE_TIMEOUT_OR_POL_LAG` | HOLD | Premature hold escalation (<20 blk) & K_POL (<3) | REVERT / `HELD` (`Escrow: hold window active | EscrowPolygonFinalityLag`) | `HOLD_REVIEW` (`R-HOLD-UNFUNDED-OR-UNFINALIZED`) | PASS |

Paper Artifacts: [results.csv](file:///E:/Projects/NRC_SH/artifacts/experiment-reports/results.csv), [latex-tables.tex](file:///E:/Projects/NRC_SH/artifacts/experiment-reports/latex-tables.tex)
