// browserClient.js — browser-side WrapSynth client.
// Same conventions as solana/client, minus the Node-only bits (fs/config/keypair):
// config + IDL are bundled, signing is delegated to the injected wallet.

import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import * as anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import * as conn_ from '../client/connection.js';
import * as pdas from '../client/pdas.js';
import * as accounts from '../client/accounts.js';
import * as secrets from '../client/secrets.js';
import * as events from '../client/events.js';
import * as wsol from '../client/wsol.js';
import * as secretRecovery from '../client/secretRecovery.js';
import { validateExternalPools } from '../client/externalPools.js';
import idl from './idl.json';
import cfgJson from './devnet-config.json';

// Public-browser RPC policy is cluster-scoped. Mainnet must never silently
// fall back to devnet endpoints (or vice versa): besides leaking user activity
// to the wrong infrastructure, cross-cluster failover produces confusingly
// empty account state. Endpoint validity is proven against the cluster genesis
// hash before an endpoint is used.
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const OFFICIAL_DEVNET_RPC = 'https://api.devnet.solana.com';
const PUBLIC_DEVNET_GPA_RPC = 'https://solana-devnet.api.onfinality.io/public';
const OFFICIAL_MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
const isDevnet = (cfgJson.cluster || 'devnet') === 'devnet';
const clusterGenesis = isDevnet ? DEVNET_GENESIS : MAINNET_GENESIS;
const clusterDefaultRpc = isDevnet ? OFFICIAL_DEVNET_RPC : OFFICIAL_MAINNET_RPC;
const clusterDefaultGpaRpc = isDevnet ? PUBLIC_DEVNET_GPA_RPC : OFFICIAL_MAINNET_RPC;

const asArray = (v) => Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [];
const configuredRpcFallbacks = asArray(cfgJson.rpcFallbacks);
const browserRpcEndpoints = [...new Set([
  cfgJson.rpc || clusterDefaultRpc,
  ...configuredRpcFallbacks,
  // Devnet retains the two known public GPA-capable providers as resilience.
  // On mainnet only explicitly configured same-cluster fallbacks are used —
  // never hardcoded devnet infrastructure.
  ...(isDevnet ? [OFFICIAL_DEVNET_RPC, PUBLIC_DEVNET_GPA_RPC] : []),
])];
const browserGpaEndpoints = [...new Set([
  cfgJson.gpaRpc || clusterDefaultGpaRpc,
  ...asArray(cfgJson.gpaRpcFallbacks),
  ...(isDevnet ? [OFFICIAL_DEVNET_RPC, PUBLIC_DEVNET_GPA_RPC] : [OFFICIAL_MAINNET_RPC]),
])].filter((url) => !url.includes('gateway.tatum.io'));
const browserRpc = browserRpcEndpoints[0];

// web3.js normally retries a 429 against the same endpoint five times, which
// turns one busy public RPC into a visible retry cascade. This fetch adapter
// instead fails over across independent same-cluster providers and remembers
// short per-endpoint cooldowns. Reusing the same signed transaction body across
// endpoints is safe: transaction inclusion is idempotent by signature.
function makeFailoverFetch(endpoints, expectedGenesis) {
  const cooldownUntil = new Map();
  const genesis = new Map(); // url -> Promise<boolean> | boolean
  let preferred = endpoints[0];

  async function validForCluster(endpoint) {
    if (!expectedGenesis) return true;
    if (genesis.get(endpoint) === true) return true;
    if (genesis.get(endpoint) === false) return false;
    if (!genesis.has(endpoint)) {
      genesis.set(endpoint, (async () => {
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'genesis-check', method: 'getGenesisHash', params: [] }),
          });
          const body = await res.json().catch(() => null);
          return body?.result === expectedGenesis;
        } catch {
          return false;
        }
      })());
    }
    const ok = await genesis.get(endpoint);
    genesis.set(endpoint, !!ok);
    return !!ok;
  }

  return async (_url, options) => {
    const now = Date.now();
    const ready = endpoints.filter((url) => (cooldownUntil.get(url) || 0) <= now);
    const candidates = ready.length ? ready : endpoints;
    // Stick with the last endpoint that succeeded. Fixed endpoint order would
    // hit the rate-limited primary first on every request during an outage,
    // doubling public-RPC pressure before even reaching the fallback.
    const ordered = [...candidates].sort((a, b) => (a === preferred ? -1 : b === preferred ? 1 : 0));
    let lastError = null;
    let skippedWrongCluster = 0;
    for (const endpoint of ordered) {
      if (!(await validForCluster(endpoint))) {
        skippedWrongCluster += 1;
        continue;
      }
      try {
        const res = await fetch(endpoint, options);
        if (res.status === 429 || res.status >= 500) {
          cooldownUntil.set(endpoint, Date.now() + (res.status === 429 ? 45000 : 10000));
          lastError = new Error(`${endpoint} returned ${res.status}`);
          continue;
        }
        // Some public gateways return HTTP 200 with a JSON-RPC error saying the
        // method is paid/unsupported. Treat that as endpoint failure and try the
        // next provider; if every provider fails, return the last response so
        // web3.js surfaces the original JSON-RPC error.
        const bodyPeek = await res.clone().text().catch(() => '');
        if (/paid plans? only|chain is not available|method .*not found|method is not available/i.test(bodyPeek)) {
          cooldownUntil.set(endpoint, Date.now() + 60000);
          lastError = res;
          continue;
        }
        cooldownUntil.delete(endpoint);
        preferred = endpoint;
        return res;
      } catch (e) {
        cooldownUntil.set(endpoint, Date.now() + 10000);
        lastError = e;
      }
    }
    if (skippedWrongCluster === ordered.length && skippedWrongCluster > 0) {
      throw new Error(`no Solana RPC endpoint matches the ${cfgJson.cluster || 'unknown'} genesis hash`);
    }
    if (lastError && typeof lastError === 'object' && 'status' in lastError) return lastError;
    throw lastError || new Error('all Solana RPC endpoints unavailable');
  };
}

export const rpcEndpointPolicy = {
  cluster: cfgJson.cluster || 'devnet',
  genesis: clusterGenesis,
  endpoints: [...browserRpcEndpoints],
  gpaEndpoints: [...browserGpaEndpoints],
};
export { pdas, accounts, secrets, events, conn_, wsol, secretRecovery };
export {
  accruePoolLocal,
  sampleWindowTwap,
  deployedBackingTwap,
  kickBacking,
  minWindowPrice,
  collateralLegValueAtPrice,
  bigintSqrt,
  spotPriceRaw as spotPriceShared,
} from '../client/marketMath.js';
export const cfg = {
  raw: cfgJson,
  rpc: browserRpc,
  programId: new PublicKey(cfgJson.programId),
  globalState: new PublicKey(cfgJson.globalState),
  wsxmrMint: new PublicKey(cfgJson.wsxmrMint),
  collateralMint: new PublicKey(cfgJson.collateralMint),
  collateralDecimals: Number(cfgJson.collateralDecimals ?? (wsol.isNativeWsol(cfgJson.collateralMint) ? 9 : 6)),
  programCollateralVault: new PublicKey(cfgJson.programCollateralVault),
  programCollateralAta: new PublicKey(cfgJson.programCollateralVault), // legacy alias
  marketPool: new PublicKey(cfgJson.market.pool),
  solEscrow: pdas.solEscrowPda(new PublicKey(cfgJson.programId)),
  market: cfgJson.market,
  externalPools: validateExternalPools(cfgJson.externalPools),
};

export const conn = new Connection(cfg.rpc, {
  commitment: 'confirmed',
  fetch: makeFailoverFetch(browserRpcEndpoints, clusterGenesis),
  disableRetryOnRateLimit: true,
});

// GPA is disabled on free Tatum. Route only account-scan calls to providers
// that support them; normal reads/writes stay on the failover pool above.
const gpaConn = new Connection(browserGpaEndpoints[0], {
  commitment: 'confirmed',
  fetch: makeFailoverFetch(browserGpaEndpoints, clusterGenesis),
  disableRetryOnRateLimit: true,
});
conn.getProgramAccounts = gpaConn.getProgramAccounts.bind(gpaConn);

const pendingBroadcasts = new Map(); // signature -> { raw, until, secretBearing, stopRebroadcastAt }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SECRET_REVEAL_SAFETY_MARGIN_SECONDS = 600;

/**
 * HTTP-poll confirmation with rebroadcast for wallet-signed transactions.
 * Wallets occasionally return a signature after a single best-effort send that
 * never reaches a leader; rebroadcasting the same signed payload until the
 * blockhash expires makes inclusion substantially more reliable on devnet.
 */
export async function confirm(sig, timeoutMs = 60_000) {
  const t0 = Date.now();
  let lastBroadcast = 0;
  while (Date.now() - t0 < timeoutMs) {
    let st = null;
    try {
      st = await conn.getSignatureStatuses([sig]);
    } catch {
      st = null;
    }
    const v = st?.value?.[0];
    if (v?.err) {
      pendingBroadcasts.delete(sig);
      throw new Error('tx failed: ' + JSON.stringify(v.err));
    }
    if (v?.confirmationStatus === 'confirmed' || v?.confirmationStatus === 'finalized') {
      pendingBroadcasts.delete(sig);
      return v;
    }
    const pending = pendingBroadcasts.get(sig);
    const rebroadcastAllowed = pending
      && Date.now() < pending.until
      && (!pending.stopRebroadcastAt || Date.now() < pending.stopRebroadcastAt);
    if (rebroadcastAllowed && Date.now() - lastBroadcast >= 2000) {
      lastBroadcast = Date.now();
      conn.sendRawTransaction(pending.raw, {
        preflightCommitment: 'processed',
        // A failed preflight must never turn a secret-bearing calldata payload
        // into a public reveal race. Non-secret transactions keep the resilient
        // skip-preflight rebroadcast path; secret-bearing transactions only
        // rebroadcast with simulation enabled and stop before their deadline.
        skipPreflight: pending.secretBearing ? false : true,
        maxRetries: 0,
      }).catch(() => {});
    }
    await sleep(2500);
  }
  pendingBroadcasts.delete(sig);
  throw new Error('confirmation timeout: ' + sig);
}
export const fetchRetry = conn_.fetchRetry;
export const program = new anchor.Program(idl, makeProvider());
export const programId = program.programId;

function makeProvider(wallet) {
  const w = wallet || { publicKey: PublicKey.default, signTransaction: async (t) => t, signAllTransactions: async (t) => t };
  return new anchor.AnchorProvider(conn, w, { commitment: 'confirmed' });
}

/** Attach the Phantom (or any injected) wallet — rebuilds the program binding. */
export function attachWallet(wallet) {
  const provider = makeProvider(wallet);
  const p = new anchor.Program(idl, provider);
  Object.assign(program, p);
  return program;
}

const hasComputeBudget = (instructions) =>
  instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId));

/**
 * Convert a legacy web3 Transaction into the v0 shape Phantom's simulation
 * guidance expects, then locally simulate it before asking the user to sign.
 * Phantom still performs its own simulation; this catches avoidable failures
 * before they become misleading wallet warnings.
 */
export async function prepareWalletTransaction(tx, wallet, { computeUnits = 400_000 } = {}) {
  const instructions = [...tx.instructions];
  if (!hasComputeBudget(instructions)) {
    instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  }
  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message();
  const vtx = new VersionedTransaction(message);
  const { value: simulation } = await conn.simulateTransaction(vtx, {
    commitment: 'confirmed',
    sigVerify: false,
  });
  if (simulation.err) {
    const err = new Error('transaction simulation failed: ' + JSON.stringify(simulation.err));
    err.simulation = simulation;
    throw err;
  }
  return vtx;
}

/**
 * Sign in the wallet, then submit through our configured RPC and keep the raw
 * payload available for confirmation-time rebroadcast. signAndSendTransaction
 * is only a fallback for wallets without plain signTransaction: it does not
 * expose the signed bytes, so a dropped wallet-side broadcast cannot be retried.
 */
export async function sendWalletTransaction(tx, wallet, opts = {}) {
  const prepared = await prepareWalletTransaction(tx, wallet, opts);
  const sendOpts = {
    preflightCommitment: 'confirmed',
    skipPreflight: false,
    maxRetries: 3,
  };
  if (typeof wallet.signTransaction === 'function') {
    const signed = await wallet.signTransaction(prepared);
    const raw = signed.serialize();
    const firstSig = signed.signatures?.[0];
    const sigBytes = firstSig instanceof Uint8Array ? firstSig : firstSig?.signature;
    if (!sigBytes) throw new Error('wallet did not sign the transaction');
    const sig = bs58.encode(sigBytes);
    const deadlineMs = opts.secretDeadlineUnix ? Number(opts.secretDeadlineUnix) * 1000 : null;
    pendingBroadcasts.set(sig, {
      raw,
      until: Date.now() + 75_000,
      secretBearing: !!opts.secretBearing,
      stopRebroadcastAt: deadlineMs
        ? deadlineMs - SECRET_REVEAL_SAFETY_MARGIN_SECONDS * 1000
        : null,
    });
    try {
      await conn.sendRawTransaction(raw, sendOpts);
    } catch {}
    return sig;
  }
  if (typeof wallet.signAndSendTransaction === 'function') {
    const result = await wallet.signAndSendTransaction(prepared, sendOpts);
    const sig = typeof result === 'string' ? result : result?.signature;
    if (!sig) throw new Error('wallet did not return a transaction signature');
    return sig;
  }
  throw new Error('wallet does not support transaction signing');
}

/**
 * Build → wallet-sign → HTTP send → HTTP-poll confirm.
 * All wallet-side txs are single-signer (the connected wallet).
 */
export async function walletTx(builder, wallet, { paceMs = 1500, ...sendOpts } = {}) {
  const tx = await builder.transaction();
  const sig = await sendWalletTransaction(tx, wallet, sendOpts);
  await confirm(sig);
  if (paceMs) await new Promise((r) => setTimeout(r, paceMs));
  return sig;
}

// ── PDA + account helpers (bound to this deployment) ───────────────────────
export const vaultPda = (lp) => pdas.vaultPda(lp, programId);
export const pendingReturns = (o) => pdas.pendingReturnsPda(o, programId);
export const vaultCollateralAta = (v) => pdas.vaultCollateralAtaPda(v, programId);
export const auctionPda = (v) => pdas.auctionPda(v, programId);
export const auctionBondEscrow = (v) => pdas.auctionBondEscrowPda(v, programId);
export const marketCollateralVault = new PublicKey(cfgJson.market.collateralVault);
export const marketWsxmrVault = new PublicKey(cfgJson.market.wsxmrVault);
export const coLpRequestEscrow = new PublicKey(cfgJson.market.coLpRequestEscrow);
export const coLpPositionPda = (vault, user, nonce) => pdas.coLpPositionPda(vault, user, nonce, programId);
export const coLpRequestPda = (id, user) => pdas.coLpRequestPda(id, user, programId);
export const collateralAccounts = (v) => ({
  collateralMint: cfg.collateralMint,
  vaultCollateralEscrow: vaultCollateralAta(v),
  collateralEscrow: cfg.programCollateralVault,
});
export const nextNonce = () => pdas.nextRequestNonce(program, cfg.globalState);
const withTimeout = (promise, ms, fallback = null) =>
  Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]).catch(() => fallback);

// GPA is unavailable on some free-tier RPCs. Try it briefly for completeness,
// then use signature-indexed recovery scanning anchored at accounts that are
// guaranteed to appear in the relevant transactions.
export const listVaults = async () => {
  const gpa = await withTimeout(program.account.vault.all(), 5000);
  if (gpa) return gpa;
  const scanned = await accounts.scanAccountsViaSignatures(conn, program, cfg.globalState, { sigLimit: 100 });
  return scanned.vaults;
};
export const scanMintsForUser = async (userPk, opts = { sigLimit: 100 }) => {
  const scanned = await accounts.scanUserRequestsViaSignatures(conn, program, userPk, opts);
  return scanned.mints;
};
export const scanBurnsForUser = async (userPk, opts = { sigLimit: 100 }) => {
  const scanned = await accounts.scanUserRequestsViaSignatures(conn, program, userPk, opts);
  return scanned.burns;
};
export const scanMarketAccounts = (sigLimit = 100) =>
  accounts.scanAccountsViaSignatures(conn, program, cfg.marketPool, { sigLimit });
