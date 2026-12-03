import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as snarkjs from "snarkjs";

const require = createRequire(import.meta.url);
const { CircomRunner, bindings: circomBindings } = require("circom2");
const { readR1csHeader } = require("r1csfile");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTRACTS_DIR = path.resolve(__dirname, "..");
const ROOT_DIR = path.resolve(CONTRACTS_DIR, "..");
const CIRCUITS_DIR = path.join(CONTRACTS_DIR, "circuits");
const BUILD_DIR = path.join(CIRCUITS_DIR, "build");
const CIRCOM_WASM_PATH = require.resolve("circom2/circom.wasm");

function swapG2ForEvm(g2) {
  return [
    [BigInt(g2[0][1]).toString(), BigInt(g2[0][0]).toString()],
    [BigInt(g2[1][1]).toString(), BigInt(g2[1][0]).toString()],
  ];
}

function vkToEvmJson(vkey) {
  return {
    alpha1: [BigInt(vkey.vk_alpha_1[0]).toString(), BigInt(vkey.vk_alpha_1[1]).toString()],
    beta2: swapG2ForEvm(vkey.vk_beta_2),
    gamma2: swapG2ForEvm(vkey.vk_gamma_2),
    delta2: swapG2ForEvm(vkey.vk_delta_2),
    ic: vkey.IC.map((pt) => [BigInt(pt[0]).toString(), BigInt(pt[1]).toString()]),
  };
}

async function compileWithCircom2(circomName) {
  const prevCwd = process.cwd();
  process.chdir(ROOT_DIR);
  try {
    const circom = new CircomRunner({
      args: [
        `contracts/circuits/${circomName}.circom`,
        "--r1cs",
        "--wasm",
        "--sym",
        "-l",
        "node_modules",
        "-o",
        "contracts/circuits/build",
      ],
      env: process.env,
      preopens: {
        ".": ".",
      },
      bindings: {
        ...circomBindings,
        fs,
      },
    });
    const wasmBytes = fs.readFileSync(CIRCOM_WASM_PATH);
    await circom.execute(wasmBytes);
  } finally {
    process.chdir(prevCwd);
  }
}

async function compileAndSetupCircuit(name, ptauPath) {
  const r1csPath = path.join(BUILD_DIR, `${name}.r1cs`);
  const symPath = path.join(BUILD_DIR, `${name}.sym`);
  const jsDir = path.join(BUILD_DIR, `${name}_js`);
  const zkey0 = path.join(BUILD_DIR, `${name}_0000.zkey`);
  const zkeyFinal = path.join(BUILD_DIR, `${name}_final.zkey`);
  const vkeyPath = path.join(BUILD_DIR, `${name}_vkey.json`);

  for (const oldPath of [r1csPath, symPath, zkey0, zkeyFinal, vkeyPath]) {
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  }
  if (fs.existsSync(jsDir)) {
    fs.rmSync(jsDir, { recursive: true, force: true });
  }

  console.log(`[zk-build] Compiling circuits/${name}.circom with circom2...`);
  await compileWithCircom2(name);

  console.log(`[zk-build] Running Groth16 setup for ${name}...`);
  await snarkjs.zKey.newZKey(r1csPath, ptauPath, zkey0);
  const beaconHash = crypto
    .createHash("sha256")
    .update(`NRC_SH_${name}_groth16_beacon_2026`)
    .digest("hex");
  await snarkjs.zKey.beacon(zkey0, zkeyFinal, `${name}_phase2`, beaconHash, 10);
  const vkey = await snarkjs.zKey.exportVerificationKey(zkeyFinal);
  fs.writeFileSync(vkeyPath, JSON.stringify(vkey, null, 2), "utf8");
  if (fs.existsSync(zkey0)) fs.unlinkSync(zkey0);

  const wasmPath = path.join(BUILD_DIR, `${name}_js`, `${name}.wasm`);
  const fd = await (await import("fastfile")).readExisting(r1csPath);
  const header = await readR1csHeader(fd, fd.readSectionMap ? undefined : null).catch(() => null);
  if (fd && typeof fd.close === "function") await fd.close();

  const r1csBytes = fs.readFileSync(r1csPath);
  // fallback via snarkjs r1cs info if needed
  return {
    name,
    constraints: header?.nConstraints ?? null,
    pubInputs: vkey.nPublic,
    r1csBytes: r1csBytes.length,
    wasmRelPath: path.relative(CONTRACTS_DIR, wasmPath).replaceAll("\\", "/"),
    zkeyRelPath: path.relative(CONTRACTS_DIR, zkeyFinal).replaceAll("\\", "/"),
    vkeyRelPath: path.relative(CONTRACTS_DIR, vkeyPath).replaceAll("\\", "/"),
    rawVk: vkey,
    evmVk: vkToEvmJson(vkey),
  };
}

async function main() {
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  // Remove any accidental earlier `..\*` artifacts from WASI backslash pathing if present
  for (const stale of fs.readdirSync(CIRCUITS_DIR)) {
    if (stale.includes("..")) {
      fs.rmSync(path.join(CIRCUITS_DIR, stale), { recursive: true, force: true });
    }
  }

  const ptauPower = 13; // 2^13 = 8,192 constraints fits both Circom circuits
  const ptau0 = path.join(BUILD_DIR, `pot${ptauPower}_0000.ptau`);
  const ptau1 = path.join(BUILD_DIR, `pot${ptauPower}_0001.ptau`);
  const ptauFinal = path.join(BUILD_DIR, `pot${ptauPower}_final.ptau`);

  if (!fs.existsSync(ptauFinal)) {
    console.log(`[zk-build] Generating BN254 Powers of Tau (power=${ptauPower})...`);
    const bn128 = await snarkjs.curves.getCurveFromName("bn128");
    await snarkjs.powersOfTau.newAccumulator(bn128, ptauPower, ptau0);
    await snarkjs.powersOfTau.contribute(
      ptau0,
      ptau1,
      "NRC_SH_pot_contrib_1",
      crypto.createHash("sha256").update("NRC_SH_pot_entropy").digest("hex")
    );
    await snarkjs.powersOfTau.beacon(
      ptau1,
      ptauFinal,
      "NRC_SH_pot_beacon",
      crypto.createHash("sha256").update("NRC_SH_pot_beacon").digest("hex"),
      10
    );
    await snarkjs.powersOfTau.preparePhase2(ptauFinal, path.join(BUILD_DIR, `pot${ptauPower}_prep.ptau`));
    fs.renameSync(path.join(BUILD_DIR, `pot${ptauPower}_prep.ptau`), ptauFinal);
    if (fs.existsSync(ptau0)) fs.unlinkSync(ptau0);
    if (fs.existsSync(ptau1)) fs.unlinkSync(ptau1);
  }

  const l1Inclusion = await compileAndSetupCircuit("l1_state_inclusion", ptauFinal);
  const beaconCheckpoint = await compileAndSetupCircuit("beacon_finality_checkpoint", ptauFinal);

  const manifest = {
    generatedAtIso: new Date().toISOString(),
    curve: "bn128",
    provingSystem: "groth16",
    ptauPower,
    circuits: {
      l1StateInclusion: l1Inclusion,
      beaconFinalityCheckpoint: beaconCheckpoint,
    },
  };
  const manifestPath = path.join(BUILD_DIR, "zk-circuits-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  console.log(`[zk-build] Wrote ${manifestPath}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[zk-build] Failed:", err);
    process.exit(1);
  });
