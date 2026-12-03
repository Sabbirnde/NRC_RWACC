import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { ethers } from "ethers";
import {
  loadAcceptedDecisionRules,
  loadSettlementConfig,
  resolveWorkspaceRoot,
  type GuardDecision,
  type OnChainReceipt,
  type PolicyId,
  type TradeOrder,
} from "@rwa/shared";
import { SettlementCoordinator } from "@rwa/runtime";
import {
  loadSavedTestnetCalibration,
  probeLiveTestnetTelemetry,
  runAllComparativeExperiments,
  runBoundedHoldLivenessSweep,
  runFinalityParetoSweep,
  runGasProfiling,
  runHtlcComparisonSuite,
  runLiveEvmFuzzing,
  runMonteCarloFaultInjection,
  runQuorumScalingBenchmark,
  runRq5ContentionAndEscalation,
  runStateProofBenchmark,
  runTestnetCalibratedComparison,
} from "@rwa/experiments";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface ActiveSession {
  coord: SettlementCoordinator;
  activeTrade: TradeOrder | null;
  ethSnapshot: { snapshotId: string; blockNumber: number } | null;
  lastDecision: GuardDecision | null;
  lastReceipt: OnChainReceipt | null;
  counter: number;
}

const DEFAULT_SHARES = ethers.parseUnits("25", 18).toString();
const DEFAULT_USDC = ethers.parseUnits("25000", 6).toString();

async function createSession(): Promise<ActiveSession> {
  const coord = await SettlementCoordinator.create();
  return {
    coord,
    activeTrade: null,
    ethSnapshot: null,
    lastDecision: null,
    lastReceipt: null,
    counter: 1,
  };
}

async function serializeState(session: ActiveSession) {
  if (!session.activeTrade) {
    return {
      activeTrade: null,
      escrowState: "UNFUNDED",
      chainHeads: session.coord.getChainHeads(),
      lastDecision: null,
      lastReceipt: null,
    };
  }
  const snap = await session.coord.bridge.getChainSnapshot(
    session.activeTrade.tradeId
  );
  return {
    activeTrade: session.activeTrade,
    ...snap,
    chainHeads: session.coord.getChainHeads(),
    lastDecision: session.lastDecision,
    lastReceipt: session.lastReceipt,
  };
}

async function startServer() {
  const workspaceRoot = resolveWorkspaceRoot();
  const app = express();
  app.use(express.json());

  const publicDir = fs.existsSync(path.join(__dirname, "public"))
    ? path.join(__dirname, "public")
    : path.resolve(__dirname, "../src/public");
  app.use(express.static(publicDir));

  let session = await createSession();

  app.get("/api/design-time", (_req, res) => {
    const config = loadSettlementConfig(workspaceRoot);
    const acceptedRules = loadAcceptedDecisionRules(workspaceRoot);
    const tlcPath = path.join(
      workspaceRoot,
      "artifacts",
      "tlc-reports",
      "summary.json"
    );
    const tlcSummary = fs.existsSync(tlcPath)
      ? JSON.parse(fs.readFileSync(tlcPath, "utf8"))
      : null;
    const tlcScalingPath = path.join(
      workspaceRoot,
      "artifacts",
      "tlc-reports",
      "scaling-benchmark.json"
    );
    const tlcScaling = fs.existsSync(tlcScalingPath)
      ? JSON.parse(fs.readFileSync(tlcScalingPath, "utf8"))
      : null;
    res.json({ config, acceptedRules, tlcSummary, tlcScaling });
  });

  app.get("/api/audit", (_req, res) => {
    res.json({
      records: session.coord.auditStore.getAll(),
      integrity: session.coord.auditStore.verifyIntegrity(),
    });
  });

  app.get("/api/runtime/state", async (_req, res) => {
    res.json({ state: await serializeState(session) });
  });

  app.post("/api/runtime/reset", async (_req, res) => {
    session = await createSession();
    res.json({
      message: "Initialized fresh dual-EVM settlement session.",
      state: await serializeState(session),
    });
  });

  app.post("/api/runtime/place-order", async (req, res) => {
    try {
      const policyId: PolicyId =
        req.body?.policyId ?? "POLICY_C_VERSIONED_EPOCH";
      if (session.activeTrade) {
        session = await createSession();
      }
      const tradeId = `TRADE-UI-${String(session.counter++).padStart(3, "0")}`;
      const order = await session.coord.authorizeOrderOnly({
        tradeId,
        policyId,
        shareAmount: DEFAULT_SHARES,
        usdcAmount: DEFAULT_USDC,
      });
      session.activeTrade = order;
      res.json({
        message: `Order ${tradeId} authorized on Ethereum at authority epoch ${order.orderEpoch} (${policyId}).`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/fund-escrow", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      const funded = await session.coord.bridge.fundEscrow(session.activeTrade);
      res.json({
        message: `Funded 25,000 USDC into Polygon PoS escrow at block #${funded.blockNumber}.`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/execute-share", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      session.ethSnapshot = await session.coord.bridge.takeEthereumSnapshot();
      const tx = await session.coord.bridge.executeShareTransfer(
        session.activeTrade.tradeId
      );
      res.json({
        message: `Ethereum share transfer executed at block #${tx.blockNumber} (commit epoch ${tx.commitEpoch}; unfinalized until +3 blocks).`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/mine-finality", async (_req, res) => {
    try {
      await session.coord.bridge.mineBlocks(3, 3);
      res.json({
        message: "Mined +3 finality blocks on Ethereum and Polygon PoS.",
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/revoke-buyer", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      const r = await session.coord.bridge.setBuyerEligibility(
        session.activeTrade.tradeId,
        false,
        "Issuer compliance revocation"
      );
      res.json({
        message: `Buyer eligibility revoked on Ethereum at new authority epoch ${r.newEpoch}.`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/record-abort", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      const r = await session.coord.bridge.recordTradeDecision(
        session.activeTrade.tradeId,
        "ABORT_FINAL",
        "Issuer recorded ABORT_FINAL"
      );
      res.json({
        message: `Recorded ABORT_FINAL for ${session.activeTrade.tradeId} at authority epoch ${r.newEpoch}.`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/trigger-reorg", async (_req, res) => {
    try {
      if (!session.activeTrade || !session.ethSnapshot) {
        throw new Error(
          "Execute share transfer first so an unfinalized snapshot exists to reorg."
        );
      }
      await session.coord.bridge.revertEthereumSnapshot(
        session.ethSnapshot.snapshotId,
        session.ethSnapshot.blockNumber,
        session.activeTrade.tradeId
      );
      session.ethSnapshot = null;
      res.json({
        message: "Triggered Ethereum reorg! Unfinalized share transfer block rolled back and logged.",
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/replay-duplicate", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      const dups = session.coord.replayDuplicateAndOutOfOrderEvents(
        session.activeTrade.tradeId
      );
      res.json({
        message: `Replayed ${dups} duplicate/out-of-order events into FinalityEventMonitor.`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/evaluate-guard", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      const out = await session.coord.evaluateAndExecute(
        session.activeTrade.tradeId
      );
      session.lastDecision = out.decision;
      if (out.receipt) session.lastReceipt = out.receipt;
      const gasMetrics = session.coord.bridge.getGasMetrics();
      res.json({
        message: `Settlement Guard decided ${out.decision.action} (${out.decision.ruleId}): ${out.decision.reason}`,
        state: { ...(await serializeState(session)), gasMetrics },
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/preset", async (req, res) => {
    try {
      const preset = String(req.body?.preset ?? "happy");
      session = await createSession();
      const policy: PolicyId =
        req.body?.policyId ?? "POLICY_C_VERSIONED_EPOCH";

      const order = await session.coord.placeAndFundOrder({
        tradeId: `PRESET-${preset.toUpperCase()}`,
        policyId: policy,
        shareAmount: DEFAULT_SHARES,
        usdcAmount: DEFAULT_USDC,
      });
      session.activeTrade = order;

      if (preset === "happy") {
        await session.coord.bridge.executeShareTransfer(order.tradeId);
        await session.coord.bridge.mineBlocks(3, 3);
      } else if (preset === "midflight_revoke") {
        await session.coord.bridge.mineBlocks(0, 3);
        await session.coord.bridge.setBuyerEligibility(
          order.tradeId,
          false,
          "Mid-flight AML hit"
        );
        await session.coord.bridge.recordTradeDecision(
          order.tradeId,
          "ABORT_FINAL",
          "Mid-flight revocation aborts trade"
        );
        await session.coord.bridge.mineBlocks(3, 0);
      } else if (preset === "reorg_abort") {
        await session.coord.bridge.mineBlocks(0, 3);
        const snap = await session.coord.bridge.takeEthereumSnapshot();
        await session.coord.bridge.executeShareTransfer(order.tradeId);
        await session.coord.evaluateAndExecute(order.tradeId);
        await session.coord.bridge.revertEthereumSnapshot(
          snap.snapshotId,
          snap.blockNumber,
          order.tradeId
        );
        await session.coord.bridge.setBuyerEligibility(
          order.tradeId,
          false,
          "Revoked during reorg"
        );
        await session.coord.bridge.recordTradeDecision(
          order.tradeId,
          "ABORT_FINAL",
          "Canonical abort after reorg"
        );
        await session.coord.bridge.mineBlocks(3, 0);
      } else if (preset === "post_commit_revoke") {
        await session.coord.bridge.executeShareTransfer(order.tradeId);
        await session.coord.bridge.mineBlocks(3, 3);
        await session.coord.bridge.setBuyerEligibility(
          order.tradeId,
          false,
          "Post-commit prospective revocation"
        );
        await session.coord.bridge.mineBlocks(3, 0);
      }

      const out = await session.coord.evaluateAndExecute(order.tradeId);
      session.lastDecision = out.decision;
      if (out.receipt) session.lastReceipt = out.receipt;
      res.json({
        message: `Preset '${preset}' settled: ${out.decision.action} (${out.chainState.escrowState}).`,
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/runtime/inject-forged", async (_req, res) => {
    try {
      if (!session.activeTrade) throw new Error("Place an order first.");
      await session.coord.bridge.injectForgedCommitMessage(
        session.activeTrade.tradeId,
        session.activeTrade.orderEpoch
      );
      res.json({
        message: "Injected forged EIP-712 Ethereum commit attestation from unauthorized key!",
        state: await serializeState(session),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/experiments/run", async (_req, res) => {
    try {
      const results = await runAllComparativeExperiments();
      res.json({ results });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/testnet/calibration", (_req, res) => {
    const calibration = loadSavedTestnetCalibration(workspaceRoot);
    const calibratedRegimes = calibration
      ? runTestnetCalibratedComparison(calibration, 500)
      : [];
    res.json({ calibration, calibratedRegimes });
  });

  app.post("/api/testnet/probe", async (_req, res) => {
    try {
      const calibration = await probeLiveTestnetTelemetry({
        sampleBlocks: 15,
        saveToDisk: true,
      });
      const calibratedRegimes = runTestnetCalibratedComparison(calibration, 500);
      res.json({ calibration, calibratedRegimes });
    } catch (err: any) {
      res.status(502).json({ error: err.message });
    }
  });

  app.post("/api/experiments/rq5-extension", async (_req, res) => {
    try {
      const rq5 = await runRq5ContentionAndEscalation();
      res.json({ rq5 });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/experiments/state-proofs", async (req, res) => {
    try {
      const seededTrades = Math.min(32, Math.max(4, Number(req.body?.seededL1TrieTrades ?? 16)));
      const stateProofs = await runStateProofBenchmark(seededTrades);
      res.json({ stateProofs });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/experiments/quorum", async (req, res) => {
    try {
      const faultTrials = Math.min(5000, Math.max(200, Number(req.body?.faultTrials ?? 2000)));
      const quorum = await runQuorumScalingBenchmark(faultTrials);
      res.json({ quorum });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/experiments/fuzz", async (req, res) => {
    try {
      const trialsPerPolicy = Math.min(100, Math.max(10, Number(req.body?.trialsPerPolicy ?? 60)));
      const seed = Number(req.body?.seed ?? 20261203);
      const fuzz = await runLiveEvmFuzzing({ trialsPerPolicy, seed });
      res.json({ fuzz });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/experiments/sweeps", async (req, res) => {
    try {
      const trialsPerPolicy = Math.min(5000, Math.max(50, Number(req.body?.trialsPerPolicy ?? 1000)));
      const revocationProbability = Number(req.body?.revocationProbability ?? 0.65);
      const duplicateProbability = Number(req.body?.duplicateProbability ?? 0.35);
      const reorderProbability = Number(req.body?.reorderProbability ?? 0.4);
      const reorgProbability = Number(req.body?.reorgProbability ?? 0.2);
      const ethereumFinalityDepth = Math.max(1, Number(req.body?.ethereumFinalityDepth ?? 12));
      const silentIssuerProbability = Number(req.body?.silentIssuerProbability ?? 0);

      const monteCarlo = runMonteCarloFaultInjection({
        trialsPerPolicy,
        revocationProbability,
        duplicateProbability,
        reorderProbability,
        reorgProbability,
        ethereumFinalityDepth,
        silentIssuerProbability,
      });
      const paretoPoints = runFinalityParetoSweep(Math.min(500, trialsPerPolicy));
      const livenessSweep = runBoundedHoldLivenessSweep(Math.min(500, trialsPerPolicy));
      const htlcComparison = runHtlcComparisonSuite();
      const gasProfiles = await runGasProfiling();

      res.json({
        monteCarlo,
        paretoPoints,
        livenessSweep,
        htlcComparison,
        gasProfiles,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/experiments/export/:kind", (req, res) => {
    const kind = req.params.kind;
    const fileMap: Record<string, string> = {
      csv: "results.csv",
      latex: "latex-tables.tex",
      md: "rq-comparison.md",
      json: "rq-comparison.json",
    };
    const fileName = fileMap[kind];
    if (!fileName) {
      res.status(404).json({ error: "Unknown export format" });
      return;
    }
    const target = path.join(workspaceRoot, "artifacts", "experiment-reports", fileName);
    if (!fs.existsSync(target)) {
      res.status(404).json({ error: `${fileName} not generated yet. Run 'npm run experiments'.` });
      return;
    }
    res.sendFile(target);
  });

  app.get("/api/figures/list", (_req, res) => {
    const figuresDir = path.join(workspaceRoot, "artifacts", "figures");
    const manifestPath = path.join(figuresDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      res.status(404).json({ error: "Figures manifest not generated yet. Run 'npm run figures'." });
      return;
    }
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      res.json(manifest);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/figures/file/:name", (req, res) => {
    const rawName = req.params.name;
    if (!/^[a-zA-Z0-9_.-]+\.(pdf|png|tex|json)$/.test(rawName)) {
      res.status(400).json({ error: "Invalid figure filename" });
      return;
    }
    const figuresDir = path.resolve(workspaceRoot, "artifacts", "figures");
    const target = path.resolve(figuresDir, rawName);
    if (!target.startsWith(figuresDir + path.sep) || !fs.existsSync(target)) {
      res.status(404).json({ error: `${rawName} not found. Run 'npm run figures'.` });
      return;
    }
    res.sendFile(target);
  });

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, () => {
    console.log(
      `[dashboard] RWA Cross-Chain Settlement Workbench listening at http://localhost:${port}`
    );
  });
}

startServer().catch((err) => {
  console.error("[dashboard] Failed to start:", err);
  process.exit(1);
});
