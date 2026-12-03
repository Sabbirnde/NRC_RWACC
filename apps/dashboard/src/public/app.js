async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// Tabs
document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
  });
});

async function loadDesignTime() {
  const data = await api("/api/design-time");
  const tlc = data.tlcSummary;
  const rules = data.acceptedRules;

  const pillTlc = document.getElementById("pill-tlc");
  if (tlc?.policyC?.safetyPassed && tlc?.policyC?.livenessPassed) {
    pillTlc.className = "pill pill-ok";
    pillTlc.textContent = "TLC: Policy C Verified (S1–S5, L1)";
  } else {
    pillTlc.className = "pill pill-warn";
    pillTlc.textContent = "TLC: Report Pending";
  }

  document.getElementById("pill-finality").textContent =
    `Finality: ETH ${rules.finalityRequirements.ethereumFinalityDepthBlocks} / POL ${rules.finalityRequirements.polygonPosFinalityDepthBlocks}`;

  if (tlc) {
    const rows = [
      {
        name: "Policy A (Order-Time Snapshot)",
        states: tlc.policyA.distinctStates,
        ok: tlc.policyA.passed,
        note: tlc.policyA.summary,
      },
      {
        name: "Policy B (Transfer-Time Re-Check)",
        states: tlc.policyB.distinctStates,
        ok: tlc.policyB.passed,
        note: tlc.policyB.summary,
      },
      {
        name: "Policy C (Safety S1–S5)",
        states: tlc.policyC.safetyCheck?.distinctStates,
        ok: tlc.policyC.safetyPassed,
        note: "Satisfies S1–S5 across reorgs, duplicate, and out-of-order messages.",
      },
      {
        name: "Policy C (Conditional Liveness L1)",
        states: tlc.policyC.livenessCheck?.distinctStates,
        ok: tlc.policyC.livenessPassed,
        note: "Settles HELD -> PAID | REFUNDED under bounded finality + bounded issuer resolution.",
      },
      {
        name: "Policy C (Unbounded Hold Check)",
        states: tlc.policyC.unboundedHoldCheck?.distinctStates,
        ok: false,
        note: "Expected counterexample proving RQ5 obligation: indefinite issuer silence stays HELD rather than unsafe release.",
      },
      ...(tlc.policyC.timeoutAndContentionCheck
        ? [
            {
              name: "Policy C (Timeout Recovery & Contention)",
              states: tlc.policyC.timeoutAndContentionCheck.distinctStates,
              ok: tlc.policyC.timeoutAndContentionPassed,
              note: "Finite-supply multi-buyer contention + Ethereum order timeout cancel proves zero locked funds (S1–S6 + Unconditional L1).",
            },
          ]
        : []),
      ...(tlc.policyC.unifiedOverrideCheck
        ? [
            {
              name: "Policy C (Unified Override & Reorgs)",
              states: tlc.policyC.unifiedOverrideCheck.distinctStates,
              ok: tlc.policyC.unifiedOverrideCheck.passed,
              note: "Unified model exercising epoch-3 override, dual-chain reorgs, forged/stale msgs, duplicates, and timeout recovery.",
            },
          ]
        : []),
      ...(tlc.policyC.unifiedCheck
        ? [
            {
              name: "Policy C (Unified Multi-Buyer Adversarial)",
              states: tlc.policyC.unifiedCheck.distinctStates,
              ok: tlc.policyC.unifiedCheck.passed,
              note: "Unified model combining per-trade revocations, contention, duplicate/forged/stale msgs, silent issuers, and timeout cancel.",
            },
          ]
        : []),
      ...(tlc.policyC.blockMempoolSafeCheck
        ? [
            {
              name: "Policy C (Block Depth & L1 Mempool Race, K_ETH=2 > D=1)",
              states: tlc.policyC.blockMempoolSafeCheck.distinctStates,
              ok: tlc.policyC.blockMempoolSafeCheck.passed,
              note: "Concrete block heights, mempool front-running revert, fork re-injection, and K > MaxForkDepth safety.",
            },
          ]
        : []),
      ...(tlc.policyC.blockMempoolShallowCheck
        ? [
            {
              name: "Policy C (Shallow Confirmation Depth K_ETH=1 <= D=1)",
              states: `${tlc.policyC.blockMempoolShallowCheck.counterexampleStates?.length ?? "-"} steps (${tlc.policyC.blockMempoolShallowCheck.distinctStates} st)`,
              ok: !tlc.policyC.blockMempoolShallowCheck.passed,
              note: "Expected S2 counterexample proving insufficient confirmation depth lets a fork rollback break PAID settlement.",
            },
          ]
        : []),
      ...(tlc.policyC.symmetricActorsCheck
        ? [
            {
              name: "Policy C (Symmetric Buyer + Seller Sanctions)",
              states: tlc.policyC.symmetricActorsCheck.distinctStates,
              ok: tlc.policyC.symmetricActorsCheck.passed,
              note: "Concurrent buyer revocation & seller freeze, conjunctive unfreeze gate, and post-commit seller quarantine.",
            },
          ]
        : []),
      ...(tlc.policyC.symmetricLivenessCheck
        ? [
            {
              name: "Policy C (Symmetric Actors Liveness L1)",
              states: tlc.policyC.symmetricLivenessCheck.distinctStates,
              ok: tlc.policyC.symmetricLivenessCheck.passed,
              note: "Unconditional termination even under permanent seller freeze, silent issuers, and quarantine recovery.",
            },
          ]
        : []),
      ...(tlc.policyC.symmetricNaiveFailCheck
        ? [
            {
              name: "Policy B Contrast (Post-Commit Seller Freeze S3 Fail)",
              states: `${tlc.policyC.symmetricNaiveFailCheck.counterexampleStates?.length ?? "-"} steps (${tlc.policyC.symmetricNaiveFailCheck.distinctStates} st)`,
              ok: !tlc.policyC.symmetricNaiveFailCheck.passed,
              note: "Expected S3 counterexample: naive refund after canonical share commit on post-commit seller freeze leaks shares+USDC.",
            },
          ]
        : []),
      ...(tlc.policyC.codeRefinementCheck
        ? [
            {
              name: "Policy C (TLA+ INSTANCE Code Refinement)",
              states: tlc.policyC.codeRefinementCheck.distinctStates,
              ok: tlc.policyC.codeRefinementCheck.passed,
              note: "Proves SpecImpl => PolicyC_VersionedEpoch!Spec (stuttering simulation across K_ETH=K_POL=3 blocks & runtime guard).",
            },
          ]
        : []),
      ...(tlc.codeRefinementProof
        ? [
            {
              name: "Code Refinement (solc SMTChecker + AST + TS Z3)",
              states: `${tlc.codeRefinementProof.obligationsPassed}/${tlc.codeRefinementProof.obligationsTotal} obl.`,
              ok: tlc.codeRefinementProof.allPassed,
              note: `solc-0.8.24 BMC queries -> Z3, build-info slot-7 & sink confinement, and symbolic Solidity/TypeScript Z3 refinement (${tlc.codeRefinementProof.totalMs} ms).`,
            },
          ]
        : []),
      ...(tlc.policyC.unboundedIndInvSliceCheck
        ? [
            {
              name: "Policy C (IndInv TLA+ Finite-Slice)",
              states: tlc.policyC.unboundedIndInvSliceCheck.distinctStates,
              ok: tlc.policyC.unboundedIndInvSliceCheck.passed,
              note: "Checks strengthened inductive invariant IndInv & SafetyInvariant directly on PolicyC_UnboundedProof.tla.",
            },
          ]
        : []),
      ...(tlc.unboundedProof
        ? [
            {
              name: "Policy C (Unbounded Z3 SMT Inductive Proof)",
              states: `${tlc.unboundedProof.passedCount}/${tlc.unboundedProof.totalObligations} obl.`,
              ok: tlc.unboundedProof.allPassed,
              note: `Unbounded authorityEpoch, reorgs, supply & uninterpreted Trade sort (S1-S6 inductive invariance + RQ5 ranking in ${tlc.unboundedProof.totalSolverMs} ms).`,
            },
          ]
        : []),
    ];

    document.getElementById("tlc-table-container").innerHTML = `
      <table>
        <thead>
          <tr><th>Check</th><th>Distinct States</th><th>Status</th><th>Finding</th></tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (r) => `
            <tr>
              <td><b>${escapeHtml(r.name)}</b></td>
              <td>${r.states ?? "-"}</td>
              <td><span class="pill ${r.ok ? "pill-ok" : "pill-fail"}">${r.ok ? "PASS" : "COUNTEREXAMPLE"}</span></td>
              <td>${escapeHtml(r.note)}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;

    const traces = [
      {
        title: `Policy A Counterexample (Violates ${tlc.policyA.violatedProperties?.join(", ") || "S4"})`,
        lines: tlc.policyA.counterexampleStates || [],
      },
      {
        title: `Policy B Counterexample (Violates ${tlc.policyB.violatedProperties?.join(", ") || "S3"})`,
        lines: tlc.policyB.counterexampleStates || [],
      },
      {
        title: "Policy C Unbounded-Hold Counterexample (RQ5 Conditional Liveness Proof Obligation)",
        lines: tlc.policyC.unboundedHoldCheck?.counterexampleStates || [],
      },
    ];

    document.getElementById("counterexamples-container").innerHTML = traces
      .map(
        (t) => `
      <details>
        <summary>${escapeHtml(t.title)} (${t.lines.length} trace states)</summary>
        <pre>${escapeHtml(t.lines.join("\n\n") || "No trace captured.")}</pre>
      </details>`
      )
      .join("");
  }

  if (data.tlcScaling?.rows) {
    document.getElementById("tlc-scaling-container").innerHTML = `
      <table>
        <thead>
          <tr><th>Config</th><th>Trades</th><th>MaxEpoch</th><th>MaxReorgs</th><th>Distinct</th><th>Generated</th><th>Time (ms)</th></tr>
        </thead>
        <tbody>
          ${data.tlcScaling.rows
            .map(
              (r) => `
            <tr>
              <td><code>${escapeHtml(r.id)}</code></td>
              <td>${r.tradesCount}</td>
              <td>${r.maxEpoch}</td>
              <td>${r.maxReorgs}</td>
              <td><b>${r.distinctStates?.toLocaleString() ?? "-"}</b></td>
              <td>${r.statesGenerated?.toLocaleString() ?? "-"}</td>
              <td>${r.elapsedMs}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  }

  document.getElementById("decision-rules-container").innerHTML = `
    <table>
      <thead>
        <tr><th>Rule ID</th><th>Action</th><th>Safety</th><th>Description</th></tr>
      </thead>
      <tbody>
        ${rules.rules
          .map((r) => {
            const cls =
              r.action === "PAY_SELLER"
                ? "pill-ok"
                : r.action === "REFUND_BUYER"
                ? "pill-fail"
                : "pill-warn";
            return `
            <tr>
              <td><code>${escapeHtml(r.ruleId)}</code></td>
              <td><span class="pill ${cls}">${escapeHtml(r.action)}</span></td>
              <td>${escapeHtml(r.requiredSafetyProperties.join(", "))}</td>
              <td>${escapeHtml(r.description)}</td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;
}

function appendLog(line) {
  const el = document.getElementById("runtime-log");
  const ts = new Date().toLocaleTimeString();
  el.textContent = `[${ts}] ${line}\n` + el.textContent;
}

function renderRuntimeState(state) {
  const badge = document.getElementById("runtime-escrow-badge");
  const view = document.getElementById("runtime-state-view");
  if (!state.activeTrade) {
    badge.className = "pill pill-neutral";
    badge.textContent = "NO ACTIVE TRADE";
    view.innerHTML = `<p class="muted">Click <b>1. Authorize & Place Order (ETH)</b> or choose a Quick Preset to launch a live dual-EVM settlement.</p>`;
    return;
  }

  const es = state.escrowState;
  badge.className =
    es === "PAID"
      ? "pill pill-ok"
      : es === "REFUNDED"
      ? "pill pill-fail"
      : es === "HELD"
      ? "pill pill-warn"
      : "pill pill-info";
  badge.textContent = `ESCROW: ${es}`;

  view.innerHTML = `
    <div class="kv-grid">
      <div class="kv-box"><div class="kv-label">Trade ID / Policy</div><div class="kv-val">${escapeHtml(state.activeTrade.tradeId)}<br><small>${escapeHtml(state.activeTrade.policyId)}</small></div></div>
      <div class="kv-box"><div class="kv-label">Authority Epoch / Buyer Eligible</div><div class="kv-val">Epoch ${state.registryEpoch} · ${state.buyerEligible ? "ELIGIBLE ✅" : "REVOKED ❌"}</div></div>
      <div class="kv-box"><div class="kv-label">Ethereum Shares (tUSTB)</div><div class="kv-val">Seller: ${escapeHtml(state.sellerShares)} · Buyer: ${escapeHtml(state.buyerShares)}</div></div>
      <div class="kv-box"><div class="kv-label">Polygon PoS USDC</div><div class="kv-val">Buyer: ${escapeHtml(state.buyerUsdc)} · Escrow: ${escapeHtml(state.escrowUsdc)} · Seller: ${escapeHtml(state.sellerUsdc)}</div></div>
      <div class="kv-box"><div class="kv-label">Chain Heads (ETH / POL)</div><div class="kv-val">ETH #${state.chainHeads.ETHEREUM} · POL #${state.chainHeads.POLYGON_POS}</div></div>
      <div class="kv-box"><div class="kv-label">Last Guard Decision</div><div class="kv-val">${state.lastDecision ? `${escapeHtml(state.lastDecision.action)} (${escapeHtml(state.lastDecision.ruleId)})` : "Not evaluated yet"}</div></div>
    </div>
    ${
      state.lastDecision
        ? `<p class="muted" style="margin-top:10px"><b>Guard Reason:</b> ${escapeHtml(state.lastDecision.reason)}</p>`
        : ""
    }
    ${
      state.lastReceipt
        ? `<p class="muted"><b>On-Chain Receipt:</b> <code>${escapeHtml(state.lastReceipt.outcome)}</code> · tx <code>${escapeHtml(state.lastReceipt.txHash.slice(0, 18))}...</code></p>`
        : ""
    }
  `;
}

async function runRuntimeAction(endpoint, body = {}) {
  try {
    const res = await api(`/api/runtime/${endpoint}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    renderRuntimeState(res.state);
    appendLog(res.message);
    await loadAuditStore();
  } catch (err) {
    appendLog(`ERROR (${endpoint}): ${err.message}`);
  }
}

document.getElementById("btn-reset-session").onclick = () => runRuntimeAction("reset");
document.getElementById("btn-step-order").onclick = () =>
  runRuntimeAction("place-order", {
    policyId: document.getElementById("select-policy").value,
  });
document.getElementById("btn-step-fund").onclick = () => runRuntimeAction("fund-escrow");
document.getElementById("btn-step-share").onclick = () => runRuntimeAction("execute-share");
document.getElementById("btn-step-finalize").onclick = () => runRuntimeAction("mine-finality");
document.getElementById("btn-step-revoke").onclick = () => runRuntimeAction("revoke-buyer");
document.getElementById("btn-step-abort").onclick = () => runRuntimeAction("record-abort");
document.getElementById("btn-step-reorg").onclick = () => runRuntimeAction("trigger-reorg");
document.getElementById("btn-step-duplicate").onclick = () => runRuntimeAction("replay-duplicate");
document.getElementById("btn-step-forged").onclick = () => runRuntimeAction("inject-forged");
document.getElementById("btn-step-guard").onclick = () => runRuntimeAction("evaluate-guard");

document.getElementById("preset-happy").onclick = () =>
  runRuntimeAction("preset", { preset: "happy" });
document.getElementById("preset-midflight").onclick = () =>
  runRuntimeAction("preset", { preset: "midflight_revoke" });
document.getElementById("preset-reorg").onclick = () =>
  runRuntimeAction("preset", { preset: "reorg_abort" });
document.getElementById("preset-postcommit").onclick = () =>
  runRuntimeAction("preset", {
    preset: "post_commit_revoke",
    policyId: document.getElementById("select-policy").value,
  });

document.getElementById("btn-run-experiments").onclick = async () => {
  const container = document.getElementById("experiments-results");
  container.innerHTML = `<p class="muted">Running 6 adversarial cross-chain scenarios across Policies A, B, and C on live Hardhat EVMs...</p>`;
  try {
    const data = await api("/api/experiments/run", { method: "POST" });
    container.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Scenario</th>
            <th>Policy</th>
            <th>Share Owner</th>
            <th>Escrow</th>
            <th>Safety S1–S5</th>
            <th>L1 Resolved</th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          ${data.results
            .map(
              (r) => `
            <tr>
              <td><b>${escapeHtml(r.scenarioName)}</b></td>
              <td><code>${escapeHtml(r.policyId)}</code></td>
              <td>${escapeHtml(r.shareOwner)}</td>
              <td><b>${escapeHtml(r.escrowOutcome)}</b></td>
              <td><span class="pill ${r.safetyPassed ? "pill-ok" : "pill-fail"}">${r.safetyPassed ? "PASS" : escapeHtml(r.violatedSafety.join(", "))}</span></td>
              <td><span class="pill ${r.livenessResolved ? "pill-ok" : "pill-warn"}">${r.livenessResolved ? "SETTLED" : "HELD"}</span></td>
              <td>${escapeHtml(r.observation)}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  } catch (err) {
    container.innerHTML = `<p class="pill pill-fail">Experiment error: ${escapeHtml(err.message)}</p>`;
  }
};

async function loadAuditStore() {
  const data = await api("/api/audit");
  const pillAudit = document.getElementById("pill-audit");
  if (data.integrity.valid) {
    pillAudit.className = "pill pill-ok";
    pillAudit.textContent = `Audit Chain: Valid (${data.integrity.totalRecords} records)`;
  } else {
    pillAudit.className = "pill pill-fail";
    pillAudit.textContent = `Audit Chain: BROKEN at #${data.integrity.brokenAtSeq}`;
  }

  document.getElementById("audit-summary-bar").textContent =
    `Total records: ${data.records.length} · SHA-256 Chain Integrity: ${data.integrity.valid ? "VERIFIED" : "INVALID"}`;

  const reversed = [...data.records].reverse().slice(0, 50);
  document.getElementById("audit-records-container").innerHTML = `
    <table>
      <thead>
        <tr><th>#</th><th>Category</th><th>Trade ID</th><th>Epoch</th><th>Hash</th><th>Payload</th></tr>
      </thead>
      <tbody>
        ${reversed
          .map(
            (rec) => `
          <tr>
            <td>${rec.seq}</td>
            <td><code>${escapeHtml(rec.category)}</code></td>
            <td>${escapeHtml(rec.tradeId)}</td>
            <td>${rec.authorityEpoch}</td>
            <td><code>${escapeHtml(rec.hash.slice(0, 14))}…</code></td>
            <td><pre style="max-height:110px;margin:0">${escapeHtml(JSON.stringify(rec.payload, null, 2))}</pre></td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

document.getElementById("btn-refresh-design").onclick = loadDesignTime;
document.getElementById("btn-refresh-audit").onclick = loadAuditStore;

function renderMonteCarloSvg(summaries) {
  const w = 520, h = 210, padL = 165, padR = 50, barH = 22, gap = 18;
  const maxW = w - padL - padR;
  const rows = summaries
    .map((m, i) => {
      const y = 18 + i * (barH + gap);
      const sw = Math.round(m.safetyPassRate * maxW);
      const color = m.safetyPassRate >= 0.999 ? "#10b981" : m.safetyPassRate >= 0.7 ? "#f59e0b" : "#ef4444";
      return `
        <text x="6" y="${y + 15}" fill="#cbd5e1" font-size="11" font-family="monospace">${escapeHtml(m.protocol.replace("POLICY_", "").replace("_ATOMIC_SWAP", ""))}</text>
        <rect x="${padL}" y="${y}" width="${maxW}" height="${barH}" rx="4" fill="#0f172a" stroke="#334155"/>
        <rect x="${padL}" y="${y}" width="${sw}" height="${barH}" rx="4" fill="${color}"/>
        <text x="${padL + maxW + 6}" y="${y + 15}" fill="#e2e8f0" font-size="11" font-weight="bold">${(m.safetyPassRate * 100).toFixed(1)}%</text>
      `;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}">${rows}</svg>`;
}

function renderParetoSvg(points) {
  const cPts = points.filter((p) => p.protocol === "POLICY_C_VERSIONED_EPOCH");
  const bPts = points.filter((p) => p.protocol === "POLICY_B_TRANSFER_RECHECK");
  const w = 520, h = 210, padL = 48, padR = 20, padT = 24, padB = 34;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const maxLat = Math.max(100, ...points.map((p) => p.meanSettlementSeconds));

  const toX = (lat) => padL + (lat / maxLat) * plotW;
  const toY = (safe) => padT + (1 - safe) * plotH;

  const lineC = cPts.map((p) => `${toX(p.meanSettlementSeconds).toFixed(1)},${toY(p.safetyPassRate).toFixed(1)}`).join(" ");
  const lineB = bPts.map((p) => `${toX(p.meanSettlementSeconds).toFixed(1)},${toY(p.safetyPassRate).toFixed(1)}`).join(" ");

  return `<svg viewBox="0 0 ${w} ${h}">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#475569"/>
    <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#475569"/>
    <text x="${padL - 36}" y="${padT + 8}" fill="#94a3b8" font-size="10">100%</text>
    <text x="${padL - 30}" y="${padT + plotH}" fill="#94a3b8" font-size="10">0%</text>
    <text x="${padL + plotW / 2 - 45}" y="${h - 6}" fill="#94a3b8" font-size="10">Mean Latency (sec)</text>
    <polyline fill="none" stroke="#10b981" stroke-width="2.5" points="${lineC}"/>
    <polyline fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="4 3" points="${lineB}"/>
    ${cPts.map((p) => `<circle cx="${toX(p.meanSettlementSeconds)}" cy="${toY(p.safetyPassRate)}" r="4" fill="#10b981"><title>Policy C k=${p.ethereumFinalityDepth}: ${(p.safetyPassRate*100).toFixed(1)}% @ ${p.meanSettlementSeconds}s</title></circle>`).join("")}
    ${bPts.map((p) => `<circle cx="${toX(p.meanSettlementSeconds)}" cy="${toY(p.safetyPassRate)}" r="3.5" fill="#f59e0b"><title>Policy B k=${p.ethereumFinalityDepth}: ${(p.safetyPassRate*100).toFixed(1)}% @ ${p.meanSettlementSeconds}s</title></circle>`).join("")}
    <text x="${padL + 10}" y="${padT + 14}" fill="#10b981" font-size="11">● Policy C (Finality-Aware)</text>
    <text x="${padL + 175}" y="${padT + 14}" fill="#f59e0b" font-size="11">● Policy B (Baseline)</text>
  </svg>`;
}

document.getElementById("btn-run-sweeps").onclick = async () => {
  const tables = document.getElementById("sweeps-tables");
  tables.innerHTML = `<p class="muted">Running Monte-Carlo trials, finality Pareto sweep, HTLC baseline, and EVM gas profiler...</p>`;
  try {
    const body = {
      trialsPerPolicy: Number(document.getElementById("sw-trials").value),
      revocationProbability: Number(document.getElementById("sw-rev").value),
      reorgProbability: Number(document.getElementById("sw-reorg").value),
      duplicateProbability: Number(document.getElementById("sw-dup").value),
      reorderProbability: Number(document.getElementById("sw-reord").value),
      ethereumFinalityDepth: Number(document.getElementById("sw-keth").value),
    };
    const data = await api("/api/experiments/sweeps", {
      method: "POST",
      body: JSON.stringify(body),
    });

    document.getElementById("chart-montecarlo").innerHTML = renderMonteCarloSvg(data.monteCarlo.summaries);
    document.getElementById("chart-pareto").innerHTML = renderParetoSvg(data.paretoPoints);

    tables.innerHTML = `
      <h3>E1: Monte-Carlo Fault Injection (${data.monteCarlo.config.trialsPerPolicy} trials/protocol)</h3>
      <table>
        <thead><tr><th>Protocol</th><th>Safety Pass</th><th>S2 Viol.</th><th>S3 Viol.</th><th>S4 Viol.</th><th>L1 Settled</th><th>Mean (s)</th><th>p95 (s)</th></tr></thead>
        <tbody>
          ${data.monteCarlo.summaries.map((m) => `
            <tr>
              <td><code>${escapeHtml(m.protocol)}</code></td>
              <td><span class="pill ${m.safetyPassRate === 1 ? "pill-ok" : "pill-fail"}">${(m.safetyPassRate * 100).toFixed(1)}%</span></td>
              <td>${(m.s2ViolationRate * 100).toFixed(1)}%</td>
              <td>${(m.s3ViolationRate * 100).toFixed(1)}%</td>
              <td>${(m.s4ViolationRate * 100).toFixed(1)}%</td>
              <td>${(m.livenessCompletionRate * 100).toFixed(1)}%</td>
              <td>${m.meanSettlementSeconds}</td>
              <td>${m.p95SettlementSeconds}</td>
            </tr>`).join("")}
        </tbody>
      </table>
      <h3 style="margin-top:16px">EVM Gas Profile (Guard vs. EIP-712 Proof Verification)</h3>
      <table>
        <thead><tr><th>Policy</th><th>Scenario</th><th>Ethereum Gas</th><th>Polygon PoS Gas</th><th>Total Gas</th></tr></thead>
        <tbody>
          ${data.gasProfiles.map((g) => `
            <tr>
              <td><code>${escapeHtml(g.policyId)}</code></td>
              <td>${escapeHtml(g.scenario)}</td>
              <td>${g.ethereumGas.toLocaleString()}</td>
              <td>${g.polygonGas.toLocaleString()}</td>
              <td><b>${g.totalGas.toLocaleString()}</b></td>
            </tr>`).join("")}
        </tbody>
      </table>
      <h3 style="margin-top:16px">E4: HTLC Atomic Swap Literature Baseline vs. Policy C</h3>
      <table>
        <thead><tr><th>Scenario</th><th>Protocol</th><th>Safety</th><th>Explanation</th></tr></thead>
        <tbody>
          ${data.htlcComparison.map((h) => `
            <tr>
              <td>${escapeHtml(h.scenario)}</td>
              <td><code>${escapeHtml(h.protocol)}</code></td>
              <td><span class="pill ${h.safetyPassed ? "pill-ok" : "pill-fail"}">${h.safetyPassed ? "PASS" : escapeHtml(h.violatedInvariant || "FAIL")}</span></td>
              <td>${escapeHtml(h.explanation)}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;
  } catch (err) {
    tables.innerHTML = `<p class="pill pill-fail">Sweep error: ${escapeHtml(err.message)}</p>`;
  }
};

document.getElementById("btn-run-fuzz").onclick = async () => {
  const container = document.getElementById("fuzz-results");
  const trials = Number(document.getElementById("fuzz-trials").value || 60);
  container.innerHTML = `<p class="muted">Running ${trials * 3} randomized adversarial traces on live Ethereum + Polygon PoS EVMs...</p>`;
  try {
    const data = await api("/api/experiments/fuzz", {
      method: "POST",
      body: JSON.stringify({ trialsPerPolicy: trials }),
    });
    const f = data.fuzz;
    container.innerHTML = `
      <p class="muted">Completed <b>${f.totalLiveEvmTraces}</b> live dual-EVM traces in <b>${(f.totalDurationMs / 1000).toFixed(2)} s</b> (seed: ${f.config.seed}).</p>
      <table>
        <thead>
          <tr><th>Policy</th><th>Trials</th><th>Safety Pass</th><th>S1</th><th>S2</th><th>S3</th><th>S4</th><th>S5</th><th>Reorgs</th><th>Forged Rej.</th><th>Dup Blocked</th><th>TLA+ Conformant</th></tr>
        </thead>
        <tbody>
          ${f.summaries.map((s) => `
            <tr>
              <td><code>${escapeHtml(s.policyId)}</code></td>
              <td>${s.trials}</td>
              <td><span class="pill ${s.safetyPassRate === 1 ? "pill-ok" : "pill-fail"}">${(s.safetyPassRate * 100).toFixed(1)}%</span></td>
              <td>${s.s1Violations}</td>
              <td>${s.s2Violations}</td>
              <td>${s.s3Violations}</td>
              <td>${s.s4Violations}</td>
              <td>${s.s5Violations}</td>
              <td>${s.reorgsExecuted}</td>
              <td>${s.forgedRejectedCount}</td>
              <td>${s.duplicateReplaysBlocked}</td>
              <td><span class="pill ${s.tlaConformanceMatched ? "pill-ok" : "pill-fail"}">${s.tlaConformanceMatched ? "MATCHED" : "MISMATCH"}</span></td>
            </tr>`).join("")}
        </tbody>
      </table>`;
  } catch (err) {
    container.innerHTML = `<p class="pill pill-fail">Fuzzing error: ${escapeHtml(err.message)}</p>`;
  }
};

function renderTestnetCalibration(data) {
  const el = document.getElementById("testnet-calibration-view");
  if (!data.calibration) {
    el.innerHTML = `<p class="muted">No saved testnet telemetry yet. Click <b>Probe Live Sepolia &amp; Polygon Amoy Finality</b>.</p>`;
    return;
  }
  const c = data.calibration;
  el.innerHTML = `
    <div class="kv-grid" style="margin-bottom:14px">
      <div class="kv-box"><div class="kv-label">Sepolia (Chain 11155111)</div><div class="kv-val">Latest #${c.sepolia.latestBlock.toLocaleString()} · Safe lag ${c.sepolia.safeLagBlocks} blk (${c.sepolia.safeLagSeconds}s) · Finalized lag ${c.sepolia.finalizedLagBlocks} blk (${c.sepolia.finalizedLagSeconds}s)</div></div>
      <div class="kv-box"><div class="kv-label">Sepolia Beacon &amp; Block Time</div><div class="kv-val">Finalized Epoch ${c.sepolia.beaconFinalizedEpoch ?? "-"} · Block ${c.sepolia.blockTimeMeanSec}s ± ${c.sepolia.blockTimeStdSec}s · RPC ${c.sepolia.rpcLatencyMeanMs}ms</div></div>
      <div class="kv-box"><div class="kv-label">Polygon Amoy (Chain 80002)</div><div class="kv-val">Latest #${c.amoy.latestBlock.toLocaleString()} · Bor Finalized lag ${c.amoy.borFinalizedLagBlocks} blk (${c.amoy.borFinalizedLagSeconds}s) · Block ${c.amoy.blockTimeMeanSec}s</div></div>
      <div class="kv-box"><div class="kv-label">Amoy L1 RootChainProxy Checkpoint</div><div class="kv-val">Last Child #${c.amoy.rootChainLastChildBlock?.toLocaleString() ?? "-"} · Lag ${c.amoy.rootChainCheckpointLagBlocks ?? "-"} blk · Mean Interval ${c.amoy.meanCheckpointIntervalSec ?? "-"}s</div></div>
    </div>
    <table>
      <thead><tr><th>Calibrated Regime (E6)</th><th>k_ETH</th><th>k_POL</th><th>Policy C Safety</th><th>Policy B Safety</th><th>Policy C Mean (s)</th><th>Policy C p95 (s)</th></tr></thead>
      <tbody>
        ${data.calibratedRegimes.map((r) => {
          const pc = r.summaries.find((s) => s.protocol === "POLICY_C_VERSIONED_EPOCH");
          const pb = r.summaries.find((s) => s.protocol === "POLICY_B_TRANSFER_RECHECK");
          return `<tr>
            <td><code>${escapeHtml(r.regimeId)}</code><br><small class="muted">${escapeHtml(r.regimeLabel)}</small></td>
            <td>${r.ethereumFinalityDepth}</td>
            <td>${r.polygonFinalityDepth}</td>
            <td><span class="pill pill-ok">${(pc.safetyPassRate * 100).toFixed(1)}%</span></td>
            <td><span class="pill pill-fail">${(pb.safetyPassRate * 100).toFixed(1)}%</span></td>
            <td><b>${pc.meanSettlementSeconds}</b></td>
            <td>${pc.p95SettlementSeconds}</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
}

async function loadTestnetCalibration() {
  const data = await api("/api/testnet/calibration");
  renderTestnetCalibration(data);
}

document.getElementById("btn-probe-testnet").onclick = async () => {
  const el = document.getElementById("testnet-calibration-view");
  el.innerHTML = `<p class="muted">Probing live public Ethereum Sepolia Beacon/RPC and Polygon Amoy Bor/RootChainProxy...</p>`;
  try {
    const data = await api("/api/testnet/probe", { method: "POST" });
    renderTestnetCalibration(data);
  } catch (err) {
    el.innerHTML = `<p class="pill pill-fail">Testnet probe error: ${escapeHtml(err.message)}</p>`;
  }
};

function renderQuorumSvg(rows) {
  const maj = rows.filter((r) => r.model === "MAJORITY_CFT");
  const w = 640, h = 210, padL = 62, padR = 54, padT = 24, padB = 34;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const maxGas = Math.max(200000, ...maj.map((r) => r.payQuorumGas));
  const xStep = plotW / Math.max(1, maj.length - 1);
  const toX = (i) => padL + i * xStep;
  const toYGas = (g) => padT + (1 - g / maxGas) * plotH;
  const toYLive = (l) => padT + (1 - l) * plotH;

  const gasLine = maj.map((r, i) => `${toX(i).toFixed(1)},${toYGas(r.payQuorumGas).toFixed(1)}`).join(" ");
  const liveLine = maj.map((r, i) => `${toX(i).toFixed(1)},${toYLive(r.livenessAt20PctCrash).toFixed(1)}`).join(" ");

  return `<svg viewBox="0 0 ${w} ${h}">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#475569"/>
    <line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#475569"/>
    <polyline fill="none" stroke="#3b82f6" stroke-width="2.5" points="${gasLine}"/>
    <polyline fill="none" stroke="#10b981" stroke-width="2.5" points="${liveLine}"/>
    ${maj.map((r, i) => `
      <circle cx="${toX(i)}" cy="${toYGas(r.payQuorumGas)}" r="4" fill="#3b82f6"><title>${r.t}-of-${r.n}: ${r.payQuorumGas.toLocaleString()} gas</title></circle>
      <circle cx="${toX(i)}" cy="${toYLive(r.livenessAt20PctCrash)}" r="4" fill="#10b981"><title>${r.t}-of-${r.n}: ${(r.livenessAt20PctCrash*100).toFixed(1)}% liveness @20% crash</title></circle>
      <text x="${toX(i) - 16}" y="${h - 8}" fill="#cbd5e1" font-size="11">${r.t}-of-${r.n}</text>
    `).join("")}
    <text x="${padL + 10}" y="${padT + 14}" fill="#3b82f6" font-size="11">● Pay Quorum Gas (max ${(maxGas/1000).toFixed(0)}k)</text>
    <text x="${padL + 230}" y="${padT + 14}" fill="#10b981" font-size="11">● Liveness @20% Crash (0–100%)</text>
  </svg>`;
}

document.getElementById("btn-run-quorum").onclick = async () => {
  const el = document.getElementById("quorum-results");
  el.innerHTML = `<p class="muted">Benchmarking live t-of-n quorum verification across n in {1, 3, 5, 7}...</p>`;
  try {
    const data = await api("/api/experiments/quorum", {
      method: "POST",
      body: JSON.stringify({ faultTrials: 2000 }),
    });
    const rows = data.quorum.rows;
    document.getElementById("chart-quorum").innerHTML = renderQuorumSvg(rows);
    el.innerHTML = `
      <table>
        <thead>
          <tr><th>Model</th><th>Quorum</th><th>Setup Gas</th><th>Pay Gas</th><th>Refund Gas</th><th>ΔGas/Sig</th><th>Live (10% Crash)</th><th>Live (20% Crash)</th><th>ByzSafe (15% Corrupt)</th></tr>
        </thead>
        <tbody>
          ${rows.map((q) => `
            <tr>
              <td><code>${escapeHtml(q.model)}</code></td>
              <td><b>${q.t}-of-${q.n}</b></td>
              <td>${q.committeeSetupGas.toLocaleString()}</td>
              <td><b>${q.payQuorumGas.toLocaleString()}</b></td>
              <td>${q.refundQuorumGas.toLocaleString()}</td>
              <td>${q.marginalPayGasPerAddedSigner !== null ? q.marginalPayGasPerAddedSigner.toLocaleString() : "-"}</td>
              <td>${(q.livenessAt10PctCrash * 100).toFixed(1)}%</td>
              <td><span class="pill pill-ok">${(q.livenessAt20PctCrash * 100).toFixed(1)}%</span></td>
              <td><span class="pill pill-info">${(q.byzantineSafetyAt15PctCorrupt * 100).toFixed(1)}%</span></td>
            </tr>`).join("")}
        </tbody>
      </table>`;
  } catch (err) {
    el.innerHTML = `<p class="pill pill-fail">Quorum benchmark error: ${escapeHtml(err.message)}</p>`;
  }
};

document.getElementById("btn-run-rq5-ext").onclick = async () => {
  const el = document.getElementById("rq5-ext-results");
  el.innerHTML = `<p class="muted">Running silent-issuer hold-timeout recovery and 4-buyer inventory contention scenarios...</p>`;
  try {
    const data = await api("/api/experiments/rq5-extension", { method: "POST" });
    el.innerHTML = `
      <table>
        <thead>
          <tr><th>Scenario</th><th>Trades</th><th>Paid</th><th>Refunded</th><th>Locked</th><th>Res. Rejected</th><th>Custodian Recov.</th><th>Seller Left (tUSTB)</th><th>Safety</th><th>Notes</th></tr>
        </thead>
        <tbody>
          ${data.rq5.scenarios.map((r) => `
            <tr>
              <td><b>${escapeHtml(r.scenarioName)}</b></td>
              <td>${r.totalTrades}</td>
              <td>${r.paidCount}</td>
              <td>${r.refundedCount}</td>
              <td><span class="pill ${r.lockedForeverCount === 0 ? "pill-ok" : "pill-fail"}">${r.lockedForeverCount}</span></td>
              <td>${r.rejectedAtReservationCount}</td>
              <td>${r.custodianRecoveries}</td>
              <td>${escapeHtml(r.sellerRemainingShares)}</td>
              <td><span class="pill ${r.safetyPassed ? "pill-ok" : "pill-fail"}">${r.safetyPassed ? "PASS" : "FAIL"}</span></td>
              <td>${escapeHtml(r.notes)}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;
  } catch (err) {
    el.innerHTML = `<p class="pill pill-fail">RQ5 extension error: ${escapeHtml(err.message)}</p>`;
  }
};

async function loadPublicationFigures() {
  const el = document.getElementById("publication-figures-view");
  if (!el) return;
  try {
    const manifest = await api("/api/figures/list");
    const figs = manifest.figures || [];
    if (!figs.length) {
      el.innerHTML = `<p class="muted">No figures found. Run <code>npm run figures</code>.</p>`;
      return;
    }
    el.innerHTML = `
      <p class="muted" style="margin-bottom:10px">Generated at <code>${escapeHtml(manifest.generatedAtIso || "")}</code> from CSV/JSON reports.</p>
      <div class="two-col">
        ${figs.map((f) => {
          const pdfHref = `/api/figures/file/${encodeURIComponent(f.pdf)}`;
          const pngHref = `/api/figures/file/${encodeURIComponent(f.png)}`;
          return `
            <div class="chart-card">
              <div class="card-header" style="margin-bottom:8px">
                <h3 style="margin:0">${escapeHtml(f.stem)}</h3>
                <div class="btn-row">
                  <a class="btn btn-secondary" href="${pdfHref}" target="_blank">PDF</a>
                  <a class="btn btn-secondary" href="${pngHref}" target="_blank">PNG</a>
                </div>
              </div>
              <a href="${pngHref}" target="_blank">
                <img src="${pngHref}" alt="${escapeHtml(f.stem)}" style="width:100%;height:auto;border-radius:6px;background:#fff" />
              </a>
            </div>`;
        }).join("")}
      </div>`;
  } catch (err) {
    el.innerHTML = `<p class="muted">Publication figures not generated yet. Run <code>npm run figures</code> (${escapeHtml(err.message)}).</p>`;
  }
}

document.getElementById("btn-refresh-figures").onclick = () => loadPublicationFigures();

document.getElementById("btn-run-state-proofs").onclick = async () => {
  const el = document.getElementById("state-proofs-results");
  el.innerHTML = `<p class="muted">Seeding Ethereum L1 storage trie &amp; benchmarking Guard, Quorums, EIP-1186 MPT, and BN254 ZK verification...</p>`;
  try {
    const data = await api("/api/experiments/state-proofs", {
      method: "POST",
      body: JSON.stringify({ seededL1TrieTrades: 16 }),
    });
    const sp = data.stateProofs;
    el.innerHTML = `
      <p class="muted">Oracle: <code>${escapeHtml(sp.witnessHeaderCommittee)}</code> · Seeded L1 Commits: <b>${sp.seededL1TrieTrades}</b> · ZK Verifier Deploy: <b>${sp.zkDeployGas.toLocaleString()}</b> gas (VK Setup: ${sp.zkVkSetupGas.toLocaleString()} gas).</p>
      <table>
        <thead>
          <tr><th>Mechanism</th><th>Trust Model</th><th>Header Sync</th><th>Verify+Settle</th><th>Total (1-tx)</th><th>Batch-16 Amort.</th><th>Calldata (B)</th><th>MPT Nodes</th></tr>
        </thead>
        <tbody>
          ${sp.rows.map((r) => `
            <tr>
              <td><b>${escapeHtml(r.label)}</b></td>
              <td>${escapeHtml(r.trustModel)}</td>
              <td>${r.headerSyncGas.toLocaleString()}</td>
              <td><b>${r.verifySettleGas.toLocaleString()}</b></td>
              <td>${r.totalSingleTxGas.toLocaleString()}</td>
              <td>${r.amortizedBatch16Gas.toLocaleString()}</td>
              <td>${r.calldataBytes.toLocaleString()}</td>
              <td>${r.mptAccountNodes !== null ? `${r.mptAccountNodes} acct / ${r.mptStorageNodes} slot` : "-"}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;
  } catch (err) {
    el.innerHTML = `<p class="pill pill-fail">State-proof benchmark error: ${escapeHtml(err.message)}</p>`;
  }
};

async function init() {
  await Promise.all([loadDesignTime(), loadAuditStore(), loadTestnetCalibration(), loadPublicationFigures()]);
  const st = await api("/api/runtime/state");
  renderRuntimeState(st.state);
}
init().catch((err) => appendLog(`Init error: ${err.message}`));
