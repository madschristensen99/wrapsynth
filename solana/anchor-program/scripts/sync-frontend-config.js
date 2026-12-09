#!/usr/bin/env node
// sync-frontend-config.js — copy a cluster deployment config into the browser
// bundle inputs and rebuild the SDK bundle + public manifest.
//
//   node scripts/sync-frontend-config.js devnet    # default devnet flow
//   node scripts/sync-frontend-config.js mainnet   # mainnet-beta deployment
//
// The browser client statically embeds solana/frontend/devnet-config.json at
// bundle time (despite the historical filename it is just "the cluster config"),
// and the public frontend reads frontend/deployment.solana.json as its manifest.
// The manifest shape carries a few enrichment fields beyond the raw cluster
// config (network/wsXmrHub/wsXMR/liquidityRouter/token program ids) that the
// frontend config validator and landing page consume — this script derives them
// so both outputs always describe the same deployment.
"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const cluster = process.argv[2] || "devnet";
const ROOT = path.join(__dirname, "..");              // solana/anchor-program
const SOLANA_ROOT = path.join(ROOT, "..");            // solana/
const REPO_ROOT = path.join(SOLANA_ROOT, "..");       // repo root

const src = {
  devnet: path.join(ROOT, "devnet", "devnet-config.json"),
  mainnet: path.join(ROOT, "mainnet", "mainnet-config.json"),
}[cluster];
if (!src) {
  console.error("usage: node scripts/sync-frontend-config.js [devnet|mainnet]");
  process.exit(1);
}
if (!fs.existsSync(src)) {
  console.error(`missing cluster config: ${src} — run the ${cluster} setup script first`);
  process.exit(1);
}

const cfg = JSON.parse(fs.readFileSync(src, "utf8"));

// Embedded browser-client copy keeps its historical filename for compatibility.
// Preserve operator-tuned browser RPC endpoints (rpc/gpaRpc) when the existing
// embedded copy already targets the same program — deployment RPCs are often
// rate-limited or keyless, and the browser copy is where tuned endpoints live.
const embeddedPath = path.join(SOLANA_ROOT, "frontend", "devnet-config.json");
const embedded = { ...cfg };
try {
  const prev = JSON.parse(fs.readFileSync(embeddedPath, "utf8"));
  if (prev.programId === cfg.programId) {
    if (prev.rpc) embedded.rpc = prev.rpc;
    if (prev.gpaRpc) embedded.gpaRpc = prev.gpaRpc;
  }
} catch {}
fs.writeFileSync(embeddedPath, JSON.stringify(embedded, null, 2));

// The public manifest gets the same RPC preservation treatment.
if (embedded.rpc) cfg.rpc = embedded.rpc;
if (embedded.gpaRpc) cfg.gpaRpc = embedded.gpaRpc;

// Public manifest = cluster config + the enrichment fields the frontend expects.
const manifest = {
  ...cfg,
  network: "solana",
  wsXmrHub: cfg.programId,
  wsXMR: cfg.wsxmrMint,
  liquidityRouter: cfg.globalState,
  collateralTokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  wsxmrTokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
};
// Preserve deployment-evidence fields from a prior manifest of the same
// program when present (binary hash, deploy signatures, LP address).
const manifestPath = path.join(REPO_ROOT, "frontend", "deployment.solana.json");
try {
  const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (prev.programId === cfg.programId) {
    for (const k of ["lpAddress", "programDeploymentSignature", "programBinarySha256", "lastProgramDataLength", "programUpgradeSignature", "oracleBootstrap", "vaults"]) {
      if (prev[k] && manifest[k] === undefined) manifest[k] = prev[k];
    }
  }
} catch {}
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

execSync(
  "npx esbuild frontend/mainapp-sdk.js --bundle --format=esm --inject:frontend/buffer-shim.js --outfile=../frontend/js/solana/sdk.js",
  { cwd: SOLANA_ROOT, stdio: "inherit" }
);
console.log(`synced ${cluster} config → browser bundle + deployment.solana.json`);
