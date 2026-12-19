// server.js — WrapSynth Solana LP node.
//
// Polls MintRequest/BurnRequest accounts for our vault and drives the atomic-
// swap handshakes. It is fully headless: no HTTP API, no inbound listener, and
// no frontend-to-LP communication. On-chain tx conventions come from solana/client (HTTP-poll
// confirm — websocket confirm dies under public devnet RPC throttling).
//
// Env:  LP_KEYPAIR (required, keypair JSON path) · DEVNET_URL · POLL_MS
//       LP_MONERO_ADDRESS · MONERO_WALLET_RPC_URL (+ usual moneroWallet env)
//       SKIP_DEPOSIT_VERIFICATION=1 (devnet only — marks mints ready w/o XMR)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { WrapSynthClient, SystemProgram } from '../client/client.js';
import { cfg } from './src/config.js';
import { JsonStore } from './src/store.js';
import { mainnetStartupProblems } from './src/startupGate.js';
import {
  BURN_SECRET_DOMAIN,
  MINT_SECRET_DOMAIN,
  loadLpSecretSeed,
  validateDeterministicStore,
} from './src/deterministicSecrets.js';
import { MintPipeline } from './src/mintPipeline.js';
import { BurnPipeline } from './src/burnPipeline.js';
import { Cranks } from './src/cranks.js';
import { KickDefense } from './src/kickDefense.js';
import * as moneroWallet from './moneroWallet.js';

// @solana/web3.js logs every internal 429 retry directly to console.error.
// Keep the signal but collapse the transport noise into a periodic summary;
// lifecycle errors still use the normal console path.
const __origConsoleError = console.error.bind(console);
let rpc429Count = 0;
let rpc429WindowStart = Date.now();
console.error = (...args) => {
  const first = args[0];
  if (typeof first === 'string' && first.includes('Server responded with 429 Too Many Requests')) {
    rpc429Count += 1;
    const now = Date.now();
    if (now - rpc429WindowStart >= 60000) {
      __origConsoleError(`[rpc] public RPC throttling: ${rpc429Count} 429 retries in the last minute`);
      rpc429Count = 0;
      rpc429WindowStart = now;
    }
    return;
  }
  __origConsoleError(...args);
};

const client = WrapSynthClient.fromDevnet(cfg.lpKeypairPath, cfg.devnetConfigPath);

// ── Mainnet safety gate ─────────────────────────────────────────────────────
// Refuse to start against a mainnet deployment with any devnet-style bypass or
// missing Monero infrastructure. SKIP_DEPOSIT_VERIFICATION would let mints be
// marked ready without real XMR arriving — catastrophic with real money — and
// without LP_MONERO_ADDRESS swept deposit recovery is impossible.
const fatalStartup = mainnetStartupProblems({ cluster: client.cfg.cluster, env: process.env, cfg });
if (fatalStartup.length) {
  console.error('REFUSING to start mainnet LP node:');
  for (const f of fatalStartup) console.error(`  - ${f}`);
  process.exit(1);
}
if (client.cfg.cluster === 'mainnet-beta' || client.cfg.cluster === 'mainnet') {
  console.log('[startup] mainnet safety gate passed — deposit verification enforced');
} else if (process.env.SKIP_DEPOSIT_VERIFICATION === '1') {
  console.log('[startup] WARNING: SKIP_DEPOSIT_VERIFICATION=1 — devnet/test use only');
}

const lpPubkey = client.payer.publicKey;
const vault = client.vaultPda(lpPubkey);
const mintSecrets = new JsonStore(cfg.secretsFile);
const burnSecrets = new JsonStore(cfg.burnSecretsFile);

// Fourfold Critical-2 remediation: legacy ledgers were keyed by client-chosen
// request id, which can collide across users. Re-key by full request PDA
// before any serving logic reads them. Collision notes are critical alerts:
// they mean the reuse precondition existed in this ledger's history.
for (const [label, store] of [['mint', mintSecrets], ['burn', burnSecrets]]) {
  for (const note of store.migrateToPdaKeys()) {
    const level = note.startsWith('CRITICAL') ? 'error' : 'log';
    console[level](`[${label} ledger migration] ${note}`);
  }
}

// Deterministic secret seed validation. An absent seed is still tolerated on
// non-mainnet for legacy random-secret development vaults, but an existing
// deterministic ledger entry without a seed (or with a mismatched seed) must
// fail closed rather than strand already-engaged mint/burn recovery material.
let lpSecretSeed = null;
try {
  lpSecretSeed = loadLpSecretSeed();
} catch (e) {
  console.error(`REFUSING to start LP node: ${e.message}`);
  process.exit(1);
}
const seedProblems = [];
for (const [label, data, domain] of [
  ['mint', mintSecrets.data, MINT_SECRET_DOMAIN],
  ['burn', burnSecrets.data, BURN_SECRET_DOMAIN],
]) {
  const hasDeterministicEntries = Object.values(data || {})
    .some((entry) => entry?.secretDerivation === 'deterministic-v1');
  if (hasDeterministicEntries && !lpSecretSeed) {
    seedProblems.push(`${label} ledger contains deterministic-v1 secrets but LP_SECRET_SEED is not configured`);
    continue;
  }
  const mismatches = validateDeterministicStore({
    seed: lpSecretSeed,
    data,
    domain,
    programId: client.programId,
  });
  if (mismatches.length) {
    seedProblems.push(`${label} ledger deterministic secret mismatch for ${mismatches.length} request(s) — wrong LP_SECRET_SEED or corrupted ledger`);
  }
}
if (seedProblems.length) {
  console.error('REFUSING to start LP node:');
  for (const p of seedProblems) console.error(`  - ${p}`);
  process.exit(1);
}

const mints = new MintPipeline({ client, vault, store: mintSecrets });
const burns = new BurnPipeline({ client, vault, store: burnSecrets });
const cranks = new Cranks({ client, vault, mintStore: mintSecrets });
const kickDefense = new KickDefense({ client, vault });

const state = {
  startedAt: Date.now(),
  scans: {},
};

// Scan scheduler: each pipeline owns an independent non-overlapping loop.
// Mint/burn scan failures must not starve the crank loop — cranks include
// time-sensitive Co-LP fulfillment and timeout cleanup. A hung or failing
// pipeline only backs off that pipeline; the others continue scanning.
function scanDelayMs(consecutiveFailures) {
  if (consecutiveFailures === 0) return cfg.pollMs;
  const exp = Math.min(consecutiveFailures - 1, 5);
  const base = Math.min(cfg.pollMs * (2 ** exp), 5 * 60 * 1000);
  return Math.round(base + Math.random() * Math.min(base, 5000));
}

function startScanLoop(name, tick) {
  const scanState = {
    lastScanAt: null,
    lastScanError: null,
    consecutiveFailures: 0,
    scanning: false,
    nextScanAt: null,
  };
  state.scans[name] = scanState;

  async function loop() {
    if (scanState.scanning) return;
    scanState.scanning = true;
    try {
      await tick();
      if (scanState.consecutiveFailures > 0) {
        console.log(`[scan:${name}] recovered after ${scanState.consecutiveFailures} failed scan(s)`);
      }
      scanState.lastScanAt = Date.now();
      scanState.lastScanError = null;
      scanState.consecutiveFailures = 0;
    } catch (e) {
      scanState.consecutiveFailures += 1;
      scanState.lastScanError = e.message ?? String(e);
      // Repeated identical RPC failures are expected during throttling. Keep the
      // first occurrence visible, then summarize occasionally instead of spamming
      // the service log every poll interval.
      if (scanState.consecutiveFailures === 1 || scanState.consecutiveFailures % 5 === 0) {
        console.error(`[scan:${name}] failure x${scanState.consecutiveFailures}:`, scanState.lastScanError);
      }
    } finally {
      scanState.scanning = false;
      const delay = scanDelayMs(scanState.consecutiveFailures);
      scanState.nextScanAt = Date.now() + delay;
      setTimeout(loop, delay);
    }
  }

  loop();
}

// ─── Start ──────────────────────────────────────────────────────────────────
console.log(`[lp-server] LP:     ${lpPubkey.toBase58()}`);
console.log(`[lp-server] vault:  ${vault.toBase58()}`);
console.log(`[lp-server] program: ${client.programId.toBase58()}`);
const redactedRpcEndpoint = (() => {
  try { return new URL(client.conn.rpcEndpoint).origin; } catch { return '<unparseable-redacted>'; }
})();
console.log(`[lp-server] rpc:    ${redactedRpcEndpoint}`);
console.log(`[lp-server] monero: ${moneroWallet.isWalletConfigured() ? 'configured' : 'NOT configured'}`);

async function startLpNode() {
  console.log('[lp-server] headless mode — no HTTP listener; processing on-chain accounts only');

  // Spawn dedicated deposit-scan monero-wallet-rpc — hosts ONLY per-mint
  // view-only wallets (ported from lp-server-js/server.js).
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const DEPOSIT_RPC_PORT = process.env.DEPOSIT_WALLET_RPC_PORT || '18083';
  const DEPOSIT_WALLET_DIR = process.env.DEPOSIT_WALLET_DIR || path.resolve(__dirname, '../../lp-server-js/monero-wallets-deposit');
  try {
    fs.mkdirSync(DEPOSIT_WALLET_DIR, { recursive: true });
    const depositRpcLog = fs.openSync(path.join(__dirname, 'monero-wallet-rpc-deposit.log'), 'a');
    const daemonAddr = process.env.MONERO_DAEMON_ADDRESS || '127.0.0.1:18081';
    const daemonSsl = process.env.MONERO_DAEMON_SSL || null;
    const daemonSslArgs = daemonSsl ? ['--daemon-ssl', daemonSsl] : [];
    const allowAnyCertArgs = process.env.MONERO_DAEMON_SSL_ALLOW_ANY_CERT === 'true' ? ['--daemon-ssl-allow-any-cert'] : [];
    const daemonIsLocal = /^(127\.0\.0\.1|localhost)(:|$)/.test(daemonAddr);
    const trustedDaemonArgs = daemonIsLocal ? ['--trusted-daemon'] : [];
    const networkArgs = ['stagenet', 'testnet'].includes(process.env.MONERO_NETWORK)
      ? [`--${process.env.MONERO_NETWORK}`]
      : [];
    const depositRpcProc = spawn('monero-wallet-rpc', [
      ...networkArgs,
      '--wallet-dir', DEPOSIT_WALLET_DIR,
      '--rpc-bind-port', String(DEPOSIT_RPC_PORT),
      '--rpc-bind-ip', '127.0.0.1',
      '--daemon-address', daemonAddr,
      ...trustedDaemonArgs,
      ...daemonSslArgs,
      ...allowAnyCertArgs,
      '--disable-rpc-login',
      '--non-interactive',
    ], { stdio: ['ignore', 'ignore', depositRpcLog], detached: true });
    depositRpcProc.unref();
    console.log(`[Startup] Deposit-scan wallet-rpc spawned on :${DEPOSIT_RPC_PORT}`);
  } catch (err) {
    console.warn('[Startup] Could not spawn deposit wallet-rpc:', err.message);
  }

  // Open the main LP wallet and resolve LP_MONERO_ADDRESS if not set.
  if (moneroWallet.isWalletConfigured()) {
    console.log('[Startup] Ensuring Monero wallet is open...');
    try {
      await moneroWallet.ensureWalletOpen();
      if (moneroWallet.isWalletRpcHealthy()) {
        try {
          const refreshRes = await moneroWallet.refreshWallet();
          console.log(`[Startup] Wallet sync complete: blocks_fetched=${refreshRes?.blocks_fetched || 0}`);
        } catch (err) {
          console.warn('[Startup] Initial wallet sync failed (will continue):', err.message);
        }
        if (!cfg.lpMoneroAddress) {
          try {
            const addrInfo = await moneroWallet.getAddresses(0);
            const fetchedAddr = addrInfo.primary;
            if (fetchedAddr && /^[459]/.test(fetchedAddr)) {
              cfg.lpMoneroAddress = fetchedAddr;
              console.log(`[Startup] LP Monero address: ${fetchedAddr}`);
            }
          } catch (err) {
            console.warn('[Startup] Could not fetch LP Monero address:', err.message);
          }
        }
      } else {
        console.error('[Startup] Monero wallet RPC unreachable — mint scanning will fail until monero-wallet-rpc is started');
      }
    } catch (err) {
      console.error('[Startup] Wallet open failed:', err.message);
    }
  }

  // The LP's own PendingReturns must exist — cancel_mint and
  // abandon_key_provided_mint both require it, and without it every expired
  // mint crank silently skips forever.
  try {
    const pr = client.pendingReturns(lpPubkey);
    if (!(await client.conn.getAccountInfo(pr))) {
      await client.rpcIx(
        client.program.methods.initializePendingReturns().accounts({
          owner: lpPubkey,
          pendingReturns: pr,
          systemProgram: SystemProgram.programId,
        }),
        []
      );
      console.log('[Startup] LP pending-returns account created');
    }
  } catch (err) {
    console.warn('[Startup] pending-returns init failed:', err.message);
  }
}

startLpNode().catch((err) => console.error('[Startup] fatal startup error:', err));
startScanLoop('mints', () => mints.tick());
startScanLoop('burns', () => burns.tick());
startScanLoop('cranks', () => cranks.tick());
startScanLoop('kick-defense', () => kickDefense.tick());
