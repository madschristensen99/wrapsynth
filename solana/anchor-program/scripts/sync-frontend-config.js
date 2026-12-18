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

function urlLooksKeyed(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password) return true;
    const hay = `${u.hostname}${u.pathname}${u.search}`;
    if (/api[-_]?key|token=|access[-_]?key|secret|auth=/i.test(hay)) return true;
    // Common keyed RPC gateway shapes. Public Solana endpoints do not carry a
    // long path token after the API version/project namespace.
    if (/alchemy\.com\/v2\/[A-Za-z0-9_-]{12,}/i.test(hay)) return true;
    if (/quicknode\.pro\/[A-Za-z0-9_-]{12,}/i.test(hay)) return true;
    if (/helius-rpc\.com\//i.test(hay) && /api-key=/i.test(hay)) return true;
    return false;
  } catch {
    return true;
  }
}

function assertBrowserRpcUrl(raw, label) {
  if (!raw) return;
  if (urlLooksKeyed(raw) && process.env.ALLOW_KEYED_BROWSER_RPC !== "1") {
    console.error(`refusing to publish keyed/private ${label} URL into browser artifacts: ${raw}`);
    console.error("set BROWSER_RPC_URL/BROWSER_GPA_RPC to an intentionally public endpoint, or ALLOW_KEYED_BROWSER_RPC=1 to override");
    process.exit(1);
  }
}

const publicDefaultRpc = cluster === "devnet"
  ? "https://api.devnet.solana.com"
  : "https://api.mainnet-beta.solana.com";
const publicDefaultGpaRpc = cluster === "devnet"
  ? "https://solana-devnet.api.onfinality.io/public"
  : "https://api.mainnet-beta.solana.com";

// Embedded browser-client copy keeps its historical filename for compatibility.
// The operator/deployment RPC is NEVER copied verbatim into browser artifacts:
// browser endpoints are selected only from BROWSER_RPC_URL/BROWSER_GPA_RPC,
// prior already-public browser tuning for the same program, or public defaults.
const embeddedPath = path.join(SOLANA_ROOT, "frontend", "devnet-config.json");
const embedded = { ...cfg };
let preservedRpc = null;
let preservedGpaRpc = null;
try {
  const prev = JSON.parse(fs.readFileSync(embeddedPath, "utf8"));
  if (prev.programId === cfg.programId && prev.cluster === cfg.cluster) {
    preservedRpc = prev.rpc || null;
    preservedGpaRpc = prev.gpaRpc || null;
  }
} catch {}

embedded.rpc = process.env.BROWSER_RPC_URL || preservedRpc || publicDefaultRpc;
embedded.gpaRpc = process.env.BROWSER_GPA_RPC || preservedGpaRpc || publicDefaultGpaRpc;
assertBrowserRpcUrl(embedded.rpc, "BROWSER_RPC_URL/rpc");
assertBrowserRpcUrl(embedded.gpaRpc, "BROWSER_GPA_RPC/gpaRpc");
if (process.env.BROWSER_RPC_FALLBACKS) {
  embedded.rpcFallbacks = process.env.BROWSER_RPC_FALLBACKS.split(",").map((x) => x.trim()).filter(Boolean);
  embedded.rpcFallbacks.forEach((u) => assertBrowserRpcUrl(u, "BROWSER_RPC_FALLBACKS"));
} else {
  delete embedded.rpcFallbacks;
}
fs.writeFileSync(embeddedPath, JSON.stringify(embedded, null, 2));

// The public manifest gets exactly the browser-safe endpoints, never the
// operator's deployment RPC.
cfg.rpc = embedded.rpc;
cfg.gpaRpc = embedded.gpaRpc;
if (embedded.rpcFallbacks) cfg.rpcFallbacks = embedded.rpcFallbacks;
else delete cfg.rpcFallbacks;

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
// program AND cluster. The frozen deployment intentionally shares its ID
// between devnet and mainnet, but not its LPs or transaction history.
const manifestPath = path.join(REPO_ROOT, "frontend", "deployment.solana.json");
try {
  const prev = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (prev.programId === cfg.programId && prev.cluster === cfg.cluster) {
    for (const k of ["lpAddress", "programDeploymentSignature", "programBinarySha256", "lastProgramDataLength", "programUpgradeSignature", "oracleBootstrap", "vaults"]) {
      if (prev[k] && manifest[k] === undefined) manifest[k] = prev[k];
    }
  }
} catch {}
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

// The browser bundle embeds the exact IDL of the build it talks to. Keep the
// copy next to browserClient.js in lockstep with the program build artifact so
// account layout changes cannot silently ship a stale decoder.
fs.copyFileSync(
  path.join(ROOT, "target", "idl", "wrapsynth_vault_manager.json"),
  path.join(SOLANA_ROOT, "frontend", "idl.json")
);

execSync(
  "npx esbuild frontend/mainapp-sdk.js --bundle --format=esm --inject:frontend/buffer-shim.js --outfile=../frontend/js/solana/sdk.js",
  { cwd: SOLANA_ROOT, stdio: "inherit" }
);
console.log(`synced ${cluster} config → browser bundle + deployment.solana.json`);
