# Issuer Authorization Changes in Cross-Chain Settlement of Tokenized Real-World Assets

Formal model checking (`TLA+` / `TLC`), Solidity smart contracts (Ethereum + Polygon PoS), finality-aware runtime settlement services, RQ1–RQ5 comparative experiments, and an interactive research workbench implementing the methodology in *Issuer Authorization Changes in Cross-Chain Settlement of Tokenized Real-World Assets*.

---

## Architecture Overview

### 1. Design-Time Analysis (Top Tier)
- **`config/settlement-config.json`** — Fund terms (`tUSTB`), route configuration (Ethereum asset ledger & Polygon PoS USDC escrow ledger, finality depths), and policy parameters (`Policies A, B, C`).
- **`specs/settlement-workflow.md`** — Formal workflow & authority model, safety invariants `S1–S5`, and conditional liveness `L1`.
- **`tla/`** — Executable TLA+ modules and TLC configurations:
  - `SettlementCommon.tla` — Shared cross-chain state machine, `S1–S5`, `L1`.
  - `PolicyA_OrderTime.tla` — Policy A (order-time snapshot; violates `S4` on mid-flight revocation).
  - `PolicyB_TransferRecheck.tla` — Policy B (unversioned transfer-time re-check; violates `S3` on post-commit revocation).
  - `PolicyC_VersionedEpoch.tla` — Policy C (proposed trade-bound versioned authority-epoch decision record + finality gate; verifies `S1–S5` and conditional `L1`).
  - `PolicyC_MultiTrade.tla` — Multi-trade concurrent contention, dual-chain (Ethereum + Polygon PoS) reorgs, and tampered-message rejection.
  - `PolicyC_TimeoutAndContention.tla` — Finite-supply multi-buyer contention + bounded hold-timeout escalation + Ethereum order cancellation proving unconditional terminal settlement without issuer liveness assumptions.
- **`tools/run-tlc.mjs`** & **`tools/benchmark-tlc.mjs`** — Executes TLC across all models and writes `artifacts/tlc-reports/{summary.json,scaling-benchmark.json}` and `specs/tlc-proof-obligations.md`.
- **`config/accepted-decision-rules.json`** — Machine-readable decision rules exported from design-time analysis and consumed at runtime.

### 2. Runtime Settlement Architecture (Bottom Tier)
- **Smart Contracts (`contracts/`)**:
  - Ethereum: `IssuerAuthorityRegistry.sol`, `TokenizedFundShare.sol`
  - Polygon PoS: `MockUSDC.sol`, `CrossChainSettlementEscrow.sol`, `EthereumMptProofVerifier.sol`, `ZkStateProofVerifier.sol`
- **Runtime Pipeline (`packages/runtime/`)**:
  - `FinalityEventMonitor` — Finality depth tracking, Ethereum reorg rollback, duplicate deduplication, receipt-to-evidence feedback loop.
  - `EvidenceVerifier` — Trade ID and monotonic `authorityEpoch` verification, rejection logging.
  - `SettlementGuard` — Applies `accepted-decision-rules.json` to route to `PAY_SELLER`, `REFUND_BUYER`, or `HOLD_REVIEW`.
  - `EscrowExecutor` — Executes `paySeller` / `refundBuyer` on Polygon PoS USDC escrow and captures `On-chain receipt (PAID / REFUNDED)`.
  - `AuditEvidenceStore` — Append-only SHA-256 hash-chained evidence & receipt store.
- **Comparative Experiments (`packages/experiments/`)** — Runs deterministic scenarios (`A/B/C`), E1–E3 sweeps with 95% Wilson/mean confidence intervals, forked-process parallel E5 180-trace live dual-EVM fuzzing (~26s), E6 Sepolia/Amoy empirical calibration, E7 `t-of-n` quorum scaling, E8 RQ5 contention & hold-timeout escalation, and E9 L1 EIP-1186 MPT vs. BN254 ZK-SNARK vs. Witness Quorum verification benchmarks against dual Hardhat EVMs, exporting `artifacts/experiment-reports/{rq-comparison.json,rq-comparison.md,results.csv,latex-tables.tex}`.
- **Publication Vector Plots (`tools/generate_figures.py`) & IEEE Manuscript (`paper/main.tex`)** — Generates 300-DPI PNG and TrueType-embedded vector PDF figures (`fig1`–`fig5`) plus `artifacts/figures/ieee-figures.tex`, integrated directly into the compile-ready IEEEtran manuscript draft `paper/main.tex` & `paper/references.bib`.
- **Interactive Research Workbench (`apps/dashboard/`)** — Web dashboard + REST API inspecting TLC traces, stepping through live dual-EVM cross-chain trades/reorgs/revocations, running RQ1–RQ5 experiments, viewing generated IEEE figures, and inspecting the SHA-256 audit store.

---

## Setup & Commands

```powershell
# 1. Install npm workspace dependencies
npm install

# 2. Provision portable OpenJDK 21 + tla2tools.jar (stored in tools/jdk and tools/tla)
npm run setup:tla

# 3. Run TLC formal verification & multi-trade scaling benchmarks
npm run verify:tlc
npm run benchmark:tlc

# 4. Export accepted decision rules artifact
npm run export:rules

# 5. Build all packages & compile Solidity contracts
npm run build

# 6. Run Solidity contract tests + runtime integration tests
npm test

# 7. Probe live Ethereum Sepolia & Polygon Amoy finality telemetry (no private key needed)
npm run probe:testnet

# 8. Run RQ1-RQ5 deterministic, Monte-Carlo, Pareto, HTLC, gas, live EVM fuzzing & calibrated sweeps
npm run experiments

# 9. Generate publication-ready IEEE PDF/PNG figures and validate paper/main.tex references
npm run figures
npm run check:paper

# 10. Deploy to live Sepolia & Polygon Amoy (requires funded keys in .env; see .env.example)
npm run deploy:sepolia
npm run deploy:amoy
npm run testnet:settle

# 11. Launch the interactive dashboard (http://localhost:3000)
npm run dashboard
```

### Policy C payout latency

After `npm run build`, run `npm run benchmark:latency` to compare at-gate and early MPT proof preparation on paired dual-EVM traces using the same 12 Ethereum / 6 Polygon PoS confirmation thresholds. The benchmark reports proof preparation, canonical block revalidation, checkpoint submission, and payout inclusion timings. The default 40 pairs cover clean commits and pre-finality reorgs. Pass a different pair count with `npm run benchmark:latency -- 60`.

Results and the separate simulation sweep for reorg sensitivity are saved to [`artifacts/experiment-reports/policy-c-latency.json`](artifacts/experiment-reports/policy-c-latency.json). The local EVM timings exclude real block intervals and public RPC network delays.
