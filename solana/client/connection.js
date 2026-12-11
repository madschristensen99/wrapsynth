// connection.js — RPC connection + transaction plumbing.
//
// DEVNET RULES (learned the hard way):
//   - Public devnet RPC rate-limits hard. anchor's .rpc() confirms via
//     websocket signature subscriptions, which die unrecoverably under 429s.
//     ALWAYS send via sendAndConfirm() here: .transaction() + HTTP send +
//     getSignatureStatuses polling (HTTP 429s auto-retry inside web3).
//   - conn.sendTransaction does NOT confirm — always await confirm() after.
//   - Read and write at the SAME commitment. The localnet suite lost a day to
//     writes confirming at "processed" while ATA reads ran at "confirmed"
//     (the confirmed bank lags on fast localnets).
//   - Pace bursts: rpcIx() sleeps ~2s after each confirmed tx to stay inside
//     the public RPC's per-IP budget. Point DEVNET_URL at a real RPC
//     (Helius/QuickNode) for anything serious.

import { ComputeBudgetProgram, Connection } from '@solana/web3.js';
import * as anchor from '@coral-xyz/anchor';

export const DEFAULT_COMMITMENT = 'confirmed';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a Connection. Some providers (Alchemy free tier) block
 * getProgramAccounts. GPA can optionally be re-routed with GPA_URL, but public
 * devnet is no longer the implicit default: signature scanning is the normal
 * discovery path, and unconditional public-devnet GPA retries caused sustained
 * 429 cascades. Everything else hits the primary endpoint.
 */
export function makeConnection(url, gpaUrl = process.env.GPA_URL || null) {
  const conn = new Connection(url, DEFAULT_COMMITMENT);
  if (!url.includes('api.devnet.solana.com') && gpaUrl && gpaUrl !== url) {
    const gpaConn = new Connection(gpaUrl, DEFAULT_COMMITMENT);
    const gpa = gpaConn.getProgramAccounts.bind(gpaConn);
    const retries = Number(process.env.GPA_RETRIES || 3);
    const retryDelayMs = Number(process.env.GPA_RETRY_DELAY_MS || 2000);
    conn.getProgramAccounts = async (...args) => {
      let last;
      for (let i = 0; i < retries; i++) {
        try {
          return await gpa(...args);
        } catch (e) {
          last = e;
          if (i < retries - 1) await sleep(retryDelayMs);
        }
      }
      throw last;
    };
  }
  return conn;
}

/** HTTP-poll confirmation — no websocket path. Throws on tx error. */
export async function confirm(conn, sig, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await conn.getSignatureStatuses([sig]);
    const v = st?.value?.[0];
    if (v?.err) throw new Error('tx failed: ' + JSON.stringify(v.err));
    if (
      v?.confirmationStatus === 'confirmed' ||
      v?.confirmationStatus === 'finalized'
    )
      return v;
    await sleep(2500);
  }
  throw new Error('confirmation timeout: ' + sig);
}

function envNumber(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Backward-compatible configured floor (microlamports per CU). */
export function priorityFeeMicroLamports() {
  return envNumber('PRIORITY_FEE_MICROLAMPORTS', 1000);
}

function percentile(sortedValues, pct) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sortedValues.length) - 1)
  );
  return sortedValues[idx];
}

/**
 * Dynamic priority fee from recent chain congestion. The legacy env var is a
 * floor, not a fixed price: a static 1k/CU bid does not clear mainnet fee
 * markets. Set PRIORITY_FEE_FIXED_MICROLAMPORTS only for local testing.
 */
export async function dynamicPriorityFeeMicroLamports(conn) {
  const fixed = Number(process.env.PRIORITY_FEE_FIXED_MICROLAMPORTS || 0);
  if (Number.isFinite(fixed) && fixed > 0) return Math.floor(fixed);
  const floor = priorityFeeMicroLamports();
  const cap = envNumber('PRIORITY_FEE_MAX_MICROLAMPORTS', 250_000);
  const pct = envNumber('PRIORITY_FEE_PERCENTILE', 75);
  const multiplier = envNumber('PRIORITY_FEE_MULTIPLIER', 1.25);
  let recent = 0;
  try {
    const rows = await conn.getRecentPrioritizationFees();
    const values = (rows || [])
      .map((r) => Number(r.prioritizationFee))
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    recent = percentile(values, pct);
  } catch (_) {
    // Not every RPC/backend implements the fee API; fall back to the floor.
  }
  const dynamic = Math.ceil(recent * multiplier);
  return Math.min(cap, Math.max(floor, dynamic));
}

export async function priorityFeeIx(conn) {
  const microLamports = await dynamicPriorityFeeMicroLamports(conn);
  if (!Number.isFinite(microLamports) || microLamports <= 0) return null;
  return ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
}

function hasComputeUnitPrice(tx) {
  return tx.instructions.some((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId) && ix.data?.[0] === 3
  );
}

/** Send + confirm via HTTP polling (429-safe), rebroadcasting the same signed
 * transaction until it lands or its blockhash expires. Congestion often drops
 * the first propagation; rebroadcasting is cheaper than rebuilding and much
 * safer than letting deadline transactions silently expire.
 */
export async function sendAndConfirm(conn, tx, signers, opts = {}) {
  if (!hasComputeUnitPrice(tx)) {
    const ix = await priorityFeeIx(conn);
    if (ix) tx.instructions.unshift(ix);
  }

  const uniqueSigners = [];
  const seen = new Set();
  for (const signer of signers) {
    const key = signer.publicKey.toBase58();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueSigners.push(signer);
    }
  }
  if (!tx.feePayer && uniqueSigners.length) tx.feePayer = uniqueSigners[0].publicKey;

  let lastValidBlockHeight = null;
  if (!tx.recentBlockhash) {
    const latest = await conn.getLatestBlockhash(DEFAULT_COMMITMENT);
    tx.recentBlockhash = latest.blockhash;
    lastValidBlockHeight = latest.lastValidBlockHeight;
  }
  tx.partialSign(...uniqueSigners);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, {
    skipPreflight: opts.skipPreflight ?? false,
    preflightCommitment: opts.preflightCommitment || DEFAULT_COMMITMENT,
    maxRetries: opts.maxRetries ?? 0,
  });

  const timeoutMs = opts.timeoutMs || 60_000;
  const rebroadcastMs = Number(process.env.TX_REBROADCAST_MS || 5000);
  const t0 = Date.now();
  let lastSend = Date.now();
  for (;;) {
    const st = await conn.getSignatureStatuses([sig]);
    const v = st?.value?.[0];
    if (v?.err) throw new Error('tx failed: ' + JSON.stringify(v.err));
    if (
      v?.confirmationStatus === 'confirmed' ||
      v?.confirmationStatus === 'finalized'
    )
      return sig;
    if (Date.now() - t0 >= timeoutMs) break;

    const expired = lastValidBlockHeight != null &&
      (await conn.getBlockHeight(DEFAULT_COMMITMENT).catch(() => 0)) > lastValidBlockHeight;
    if (expired) {
      throw new Error('blockhash expired before confirmation: ' + sig);
    }
    if (!expired && Date.now() - lastSend >= rebroadcastMs) {
      try {
        await conn.sendRawTransaction(raw, {
          skipPreflight: true,
          maxRetries: 0,
        });
        lastSend = Date.now();
      } catch (_) {
        // Rebroadcast best-effort; normal polling decides final success/expiry.
      }
    }
    await sleep(2500);
  }
  throw new Error('confirmation timeout: ' + sig);
}

/**
 * Anchor builder → built tx → HTTP send/confirm. Payer must be included in
 * signers (it is the fee payer set by builder.transaction()).
 */
export async function rpcIx(conn, builder, signers, { paceMs = 2000, computeUnits = 400_000 } = {}) {
  const tx = await builder.transaction();
  // Several request/account handshakes sit just above the chain's 200k default
  // once oracle accrual is active. Give ordinary keeper transactions a bounded
  // safety margin unless the caller already chose an explicit budget.
  if (!tx.instructions.some((ix) => ix.programId.equals(ComputeBudgetProgram.programId))) {
    tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  }
  const sig = await sendAndConfirm(conn, tx, signers);
  if (paceMs) await sleep(paceMs);
  return sig;
}

/** Retry wrapper for read calls that can hit 429s. */
export async function fetchRetry(fn, tries = 8, delayMs = 3000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(delayMs);
    }
  }
  throw last;
}

/** Minimal anchor.Wallet over a raw Keypair (LP server side — no adapter). */
export class KeypairWallet {
  constructor(keypair) {
    this.payer = keypair;
    this.publicKey = keypair.publicKey;
  }
  async signTransaction(tx) {
    tx.partialSign(this.payer);
    return tx;
  }
  async signAllTransactions(txs) {
    return txs.map((tx) => {
      tx.partialSign(this.payer);
      return tx;
    });
  }
}

export function makeProvider(conn, keypair) {
  return new anchor.AnchorProvider(conn, new KeypairWallet(keypair), {
    commitment: DEFAULT_COMMITMENT,
  });
}

export function loadProgram(conn, keypair, idl) {
  return new anchor.Program(idl, makeProvider(conn, keypair));
}
