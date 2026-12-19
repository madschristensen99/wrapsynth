// moneroWallet.js — monero-wallet-rpc client for the LP server
// Handles: scanning for deposits, sending XMR, wallet state queries

import crypto from 'crypto';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { setTimeout as sleep } from 'timers/promises';
import * as ed from '@noble/ed25519';
import { keccak_256 } from '@noble/hashes/sha3';

// Set up SHA-512 sync for @noble/ed25519 (same as moneroCrypto.js)
if (!ed.etc.sha512Sync) {
  ed.etc.sha512Sync = (...m) => crypto.createHash('sha512').update(Buffer.concat(m)).digest();
}

// ─── Config ─────────────────────────────────────────────────────────────────
const LP_SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVM_LP_SERVER_DIR = path.resolve(LP_SERVER_DIR, '../../lp-server-js');
const WALLET_RPC_URL = process.env.MONERO_WALLET_RPC_URL || null;
const WALLET_RPC_USER = process.env.MONERO_WALLET_RPC_USER || null;
const WALLET_RPC_PASSWORD = process.env.MONERO_WALLET_RPC_PASSWORD || null;
const WALLET_RPC_PORT = WALLET_RPC_URL ? new URL(WALLET_RPC_URL).port : '18082';
const WALLET_RPC_HOST = WALLET_RPC_URL ? new URL(WALLET_RPC_URL).hostname : '127.0.0.1';

// Dedicated deposit-scan wallet-rpc — a SEPARATE monero-wallet-rpc instance
// (spawned by server.js) hosting ONLY per-mint view-only deposit wallets.
// This removes both reasons wallet-rpc scanning was once-only: the main LP
// wallet is never evicted, and cache corruption on reopen can't block the
// primary path (stale deposit wallets are disposable — regenerate at will).
const DEPOSIT_RPC_URL = process.env.DEPOSIT_WALLET_RPC_URL || 'http://127.0.0.1:18083';
const DEPOSIT_WALLET_DIR = process.env.DEPOSIT_WALLET_DIR || path.join(EVM_LP_SERVER_DIR, 'monero-wallets-deposit');

// Fallback Monero daemon URLs for getDaemonHeight()
// Used in order until one succeeds
const DAEMON_URLS = (
  process.env.MONERO_DAEMON_URLS
    ? process.env.MONERO_DAEMON_URLS.split(',').map(s => s.trim()).filter(Boolean)
    : ['http://127.0.0.1:18081']
);
const MONERO_NETWORK = process.env.MONERO_NETWORK || '';
// Static fallback only. The authoritative source is the daemon's own nettype
// (queried lazily and cached): sweeping with a mainnet byte against a stagenet
// payout scans the wrong address and reports zero balance.
const MONERO_NET_BYTES = { mainnet: 0x12, testnet: 0x35, stagenet: 0x18 };
const MONERO_NET_BYTE = MONERO_NET_BYTES[MONERO_NETWORK] ?? 0x12;
let _daemonNetByte = MONERO_NETWORK ? MONERO_NET_BYTE : 0;

export async function resolveNetByte() {
  if (_daemonNetByte) return _daemonNetByte;
  for (const daemonUrl of DAEMON_URLS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${daemonUrl}/json_rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info', params: {} }),
        signal: controller.signal,
      });
      const data = await res.json();
      const r = data.result || {};
      if (r.mainnet) _daemonNetByte = 0x12;
      else if (r.stagenet) _daemonNetByte = 0x18;
      else if (r.testnet) _daemonNetByte = 0x35;
      if (_daemonNetByte) return _daemonNetByte;
    } catch {} finally {
      clearTimeout(timeout);
    }
  }
  // Fall back to the configured/env byte rather than blocking recovery paths.
  _daemonNetByte = MONERO_NET_BYTE;
  return _daemonNetByte;
}

// ─── Wallet Mutex ───────────────────────────────────────────────────────────
// monero-wallet-rpc only supports one open wallet at a time.
// Serialize operations that switch wallets (pollForDeposit, sendXmr) to prevent
// concurrent mint scanning + burn sending from corrupting wallet state.
let _walletLock = Promise.resolve();
function withWalletLock(fn) {
  const run = _walletLock.then(fn, fn);
  _walletLock = run.catch(() => {});
  return run;
}

// ─── RPC Helper ───────────────────────────────────────────────────────────────

function getAuthHeader() {
  if (!WALLET_RPC_USER) return undefined;
  const creds = WALLET_RPC_PASSWORD
    ? `${WALLET_RPC_USER}:${WALLET_RPC_PASSWORD}`
    : WALLET_RPC_USER;
  return 'Basic ' + Buffer.from(creds).toString('base64');
}

let _walletRpcHealthy = null; // null = unknown, true = healthy, false = unreachable

async function walletRpc(method, params = {}, retries = 3, timeoutMs = 60000) {
  if (!WALLET_RPC_URL) {
    throw new Error('MONERO_WALLET_RPC_URL not configured — start monero-wallet-rpc and set this in .env');
  }

  const headers = { 'Content-Type': 'application/json' };
  const auth = getAuthHeader();
  if (auth) headers['Authorization'] = auth;

  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(WALLET_RPC_URL + '/json_rpc', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`wallet-rpc HTTP ${res.status}`);
      }

      const data = await res.json();
      if (data.error) {
        throw new Error(`wallet-rpc error: ${JSON.stringify(data.error)}`);
      }

      _walletRpcHealthy = true;
      return data.result;
    } catch (err) {
      lastErr = err;
      if (err.name === 'AbortError') {
        lastErr = new Error(`wallet-rpc timeout: ${method} took >60s`);
      }
      // Only retry on connection errors, not application errors (already exists, file errors, etc.)
      const isConnectionError = lastErr.message.includes('fetch failed')
        || lastErr.message.includes('ECONNREFUSED')
        || lastErr.message.includes('timeout')
        || lastErr.name === 'AbortError';
      if (attempt < retries && isConnectionError) {
        const backoff = attempt * 1000;
        console.warn(`[Monero] walletRpc ${method} attempt ${attempt}/${retries} failed: ${lastErr.message}, retrying in ${backoff}ms...`);
        await new Promise(r => setTimeout(r, backoff));
      } else {
        break; // Don't retry on application errors
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  _walletRpcHealthy = false;
  throw new Error(
    `wallet-rpc unreachable after ${retries} attempts: ${lastErr.message}. ` +
    `Ensure monero-wallet-rpc is running at ${WALLET_RPC_URL}`
  );
}

// ─── Balance & Transfers ────────────────────────────────────────────────────

/**
 * Get wallet balance (unlocked only)
 */
export async function getBalance(accountIndex = 0) {
  const res = await walletRpc('get_balance', { account_index: accountIndex });
  return {
    balance: BigInt(res.balance),
    unlockedBalance: BigInt(res.unlocked_balance),
  };
}

/**
 * Refresh the wallet to sync with the blockchain.
 * Needed after wallet regeneration to detect incoming transactions.
 */
export async function refreshWallet() {
  try {
    const res = await walletRpc('refresh', {}, 3, 300000);
    console.log(`[Monero] Wallet refresh complete: blocks_fetched=${res.blocks_fetched || 0}`);
    return res;
  } catch (err) {
    console.warn('[Monero] Wallet refresh failed:', err.message);
    return null;
  }
}

/**
 * Get incoming transfers since a given block height.
 * Returns array of { txid, amount, address, subaddrIndex, height, timestamp }
 */
export async function getIncomingTransfers(opts = {}) {
  const {
    accountIndex = 0,
    subaddrIndices = null,
    minHeight = 0,
  } = opts;

  const params = {
    in: true,
    account_index: accountIndex,
  };

  if (minHeight > 0) {
    params.filter_by_height = true;
    params.min_height = minHeight;
  }

  if (subaddrIndices) {
    params.subaddr_indices = subaddrIndices;
  }

  const res = await walletRpc('get_transfers', params);
  const incoming = res.in || [];

  return incoming
    .filter(t => t.height >= minHeight)
    .map(t => ({
      txid: t.txid,
      amount: BigInt(t.amount),
      address: t.address,
      subaddrIndex: t.subaddr_index,
      height: t.height,
      timestamp: t.timestamp,
      confirmations: t.confirmations,
    }));
}

/**
 * Verify a payment to an address using the transaction secret key (check_tx_key).
 *
 * Mint deposits are USER-VIEWABLE (view pub = user's key), so the LP cannot scan
 * them. Instead the user submits txid + txKey after sending, and the LP calls
 * check_tx_key to learn how much that transaction paid to the deposit address.
 * Works on any address — the open wallet only supplies the daemon connection.
 *
 * @param {string} txid - transaction hash (64-char hex)
 * @param {string} txKey - transaction secret key r (64-char hex)
 * @param {string} address - deposit address to check
 * @returns {Promise<{received: bigint, confirmations: number, inPool: boolean}>}
 */
export async function checkTxKey(txid, txKey, address) {
  const res = await walletRpc('check_tx_key', {
    txid,
    tx_key: txKey,
    address,
  });
  return {
    received: BigInt(res.received || 0),
    confirmations: res.confirmations ?? 0,
    inPool: !!res.in_pool,
  };
}

// ─── Daemon-level deposit scanner ───────────────────────────────────────────
// Fallback for when monero-wallet-rpc scanning fails (corrupt wallet files,
// flaky remote daemon, etc). Scans blocks directly via daemon JSON RPC and
// decodes outputs with the deposit view key — no wallet file involved.

const _ED_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const _ED_G = ed.ExtendedPoint.BASE;
const _B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const _B58_BLOCK_SIZES = { 0: 0, 2: 1, 3: 2, 5: 3, 6: 4, 7: 5, 9: 6, 10: 7, 11: 8 };

function _keccak(buf) {
  return Buffer.from(keccak_256(buf));
}
function _varint(n) {
  const b = []; do { let x = n & 0x7f; n >>= 7; if (n) x |= 0x80; b.push(x); } while (n);
  return Buffer.from(b);
}
function _readVarint(buf, off) {
  let v = 0, s = 0;
  while (true) { v |= (buf[off] & 0x7f) << s; if (!(buf[off] & 0x80)) return [v, off + 1]; s += 7; off++; }
}
function _scReduce(leBuf) {
  return BigInt('0x' + Buffer.from(leBuf).reverse().toString('hex')) % _ED_L;
}
function _toLe32(n) {
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
}

// Monero block-base58 decode → { spendPub, viewPub } as 32-byte Buffers
function _decodeMoneroAddress(addr) {
  const out = [];
  for (let i = 0; i < addr.length; i += 11) {
    const chunk = addr.slice(i, i + 11);
    let v = 0n;
    for (const c of chunk) v = v * 58n + BigInt(_B58.indexOf(c));
    const n = _B58_BLOCK_SIZES[chunk.length];
    if (n == null) throw new Error('bad base58 block size');
    const b = Buffer.alloc(n);
    let t = v;
    for (let k = n - 1; k >= 0; k--) { b[k] = Number(t & 0xffn); t >>= 8n; }
    out.push(b);
  }
  const raw = Buffer.concat(out);
  if (raw.length < 69) throw new Error('decoded address too short');
  return { spendPub: raw.slice(1, 33), viewPub: raw.slice(33, 65) };
}

// Extract tx pubkeys from tx_extra (tag 0x01 main, 0x04 additional)
function _txPubkeys(extraHex) {
  const e = Buffer.from(extraHex || '', 'hex');
  const pubs = [];
  let i = 0;
  while (i < e.length) {
    const tag = e[i++];
    if (tag === 0) continue;
    if (tag === 1) { pubs.push(e.slice(i, i + 32)); i += 32; }
    else if (tag === 2) { const [l, ni] = _readVarint(e, i); i = ni + l; }
    else if (tag === 3) { const [l, ni] = _readVarint(e, i); i = ni + l; }
    else if (tag === 4) { const [c, ni] = _readVarint(e, i); i = ni; for (let k = 0; k < c; k++) { pubs.push(e.slice(i, i + 32)); i += 32; } }
    else break;
  }
  return pubs;
}

// Check if a tx pays `spendPub`/`viewKeyScalar`, return [{index, amount}] matches.
function _matchTxOutputs(txJson, viewKeyScalar, spendPubPoint) {
  const pubs = _txPubkeys(txJson.extra);
  const matches = [];
  for (const R of pubs) {
    let Rpt;
    try { Rpt = ed.ExtendedPoint.fromHex(R); } catch { continue; }
    const deriv = Buffer.from(Rpt.multiply(viewKeyScalar).multiply(8n).toRawBytes());
    for (let o = 0; o < (txJson.vout || []).length; o++) {
      const tk = txJson.vout[o].target && txJson.vout[o].target.tagged_key;
      const target = tk ? tk.key : (txJson.vout[o].target && txJson.vout[o].target.key);
      if (!target) continue;
      // Fast reject via view tag when present
      if (tk && tk.view_tag != null) {
        const vt = _keccak(Buffer.concat([Buffer.from('view_tag'), deriv, _varint(o)]))[0];
        if (vt !== parseInt(tk.view_tag, 16)) continue;
      }
      const scalar1 = _scReduce(_keccak(Buffer.concat([deriv, _varint(o)])));
      const P = _ED_G.multiply(scalar1).add(spendPubPoint).toRawBytes();
      if (Buffer.from(P).toString('hex') !== target) continue;
      // Decode amount: amount = low 8 bytes of (encAmount XOR keccak("amount"||scalar1_LE))
      let amount = null;
      const ecdh = txJson.rct_signatures && txJson.rct_signatures.ecdhInfo && txJson.rct_signatures.ecdhInfo[o];
      if (ecdh && ecdh.amount) {
        const amtKey = _keccak(Buffer.concat([Buffer.from('amount'), _toLe32(scalar1)]));
        const enc = Buffer.from(ecdh.amount, 'hex');
        const dec = Buffer.alloc(8);
        for (let k = 0; k < 8; k++) dec[k] = enc[k] ^ amtKey[k];
        amount = dec.readBigUInt64LE();
      }
      matches.push({ index: o, amount });
    }
  }
  return matches;
}

async function _daemonJson(daemonUrl, path, body, timeoutMs = 60000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${daemonUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`daemon HTTP ${res.status} ${path}`);
    return res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Scan blocks [fromHeight, toHeight] on the daemon for outputs paying
 * `depositAddress` decodable with `viewKeyHex`. Returns [{txid, amount, height}].
 * Bypasses monero-wallet-rpc entirely — used as a fallback when wallet scanning
 * fails to detect a deposit that is verifiably on-chain.
 */
export async function scanDepositViaDaemon(depositAddress, viewKeyHex, fromHeight, toHeight) {
  const { spendPub } = _decodeMoneroAddress(depositAddress);
  const spendPubPoint = ed.ExtendedPoint.fromHex(spendPub);
  const viewKeyScalar = _scReduce(Buffer.from(viewKeyHex.replace(/^0x/, ''), 'hex'));
  const found = [];

  let lastErr = null;
  for (const daemonUrl of DAEMON_URLS) {
    try {
      // Scan BACKWARDS from tip — deposits almost always sit in recent
      // blocks, so newest-first finds them after a few blocks instead of
      // grinding the whole range. Early-exit on first match.
      const CHUNK = 20;
      const BLOCK_CONCURRENCY = Number(process.env.DAEMON_SCAN_BLOCK_CONCURRENCY || 2);
      const totalBlocks = toHeight - fromHeight + 1;
      let scanned = 0;
      scanLoop:
      for (let top = toHeight; top >= fromHeight; top -= CHUNK) {
        const bottom = Math.max(fromHeight, top - CHUNK + 1);
        const heights = [];
        for (let h = top; h >= bottom; h--) heights.push(h);
        // Fetch this chunk's blocks in parallel batches
        const txJobs = []; // {txid, height}
        for (let i = 0; i < heights.length; i += BLOCK_CONCURRENCY) {
          const batch = heights.slice(i, i + BLOCK_CONCURRENCY);
          const blocks = await Promise.all(batch.map(h =>
            _daemonJson(daemonUrl, '/json_rpc', {
              jsonrpc: '2.0', id: '0', method: 'get_block', params: { height: h },
            }).then(blk => ({ blk, h }))
          ));
          for (const { blk, h } of blocks) {
            const hashes = (blk.result && blk.result.tx_hashes) || [];
            for (const txid of hashes) txJobs.push({ txid, height: h });
          }
        }
        scanned += heights.length;
        // Match response txs by tx_hash, NOT by array index — the daemon
        // omits hashes it can't find, which silently shifted res.txs[j]
        // vs batch[j] attribution before.
        for (let i = 0; i < txJobs.length; i += 50) {
          const batch = txJobs.slice(i, i + 50);
          const res = await _daemonJson(daemonUrl, '/get_transactions', {
            txs_hashes: batch.map(t => t.txid), decode_as_json: true,
          });
          const heightByHash = new Map(batch.map(t => [t.txid, t.height]));
          for (const t of (res.txs || [])) {
            let txJson;
            try { txJson = JSON.parse(t.as_json); } catch { continue; }
            const matches = _matchTxOutputs(txJson, viewKeyScalar, spendPubPoint);
            for (const m of matches) {
              found.push({ txid: t.tx_hash, amount: m.amount, height: heightByHash.get(t.tx_hash) ?? 0, outputIndex: m.index, unlockTime: Number(txJson.unlock_time || 0) });
            }
          }
          if (found.length > 0) break scanLoop; // deposit found — stop early
        }
        if (totalBlocks > 100 && scanned % 100 < CHUNK) {
          console.log(`[Monero] daemon-scan progress: ${scanned}/${totalBlocks} blocks (${daemonUrl})`);
        }
      }
      return found; // success on this daemon ([] = genuinely no deposit)
    } catch (err) {
      console.warn(`[Monero] daemon scan via ${daemonUrl} failed: ${err.message}, trying next...`);
      lastErr = err;
    }
  }
  // All daemons failed — must NOT return an empty result. The caller advances
  // its scan cursor on success, so a silent [] skips these blocks forever
  // (the permanent deposit-miss bug). Throw so the range is retried next poll.
  throw lastErr || new Error('daemon deposit scan: all daemons failed');
}

/**
 * Scan the daemon mempool for unconfirmed outputs paying `depositAddress`.
 * Detection only — callers should log pool hits but only ACT on confirmed
 * deposits (a dropped pool tx must never trigger setMintReady).
 */
const mempoolRestrictedDaemons = new Set();

export async function scanMempoolViaDaemon(depositAddress, viewKeyHex) {
  const { spendPub } = _decodeMoneroAddress(depositAddress);
  const spendPubPoint = ed.ExtendedPoint.fromHex(spendPub);
  const viewKeyScalar = _scReduce(Buffer.from(viewKeyHex.replace(/^0x/, ''), 'hex'));
  const found = [];
  for (const daemonUrl of DAEMON_URLS) {
    if (mempoolRestrictedDaemons.has(daemonUrl)) continue;
    try {
      const res = await _daemonJson(daemonUrl, '/get_transaction_pool', {});
      for (const p of (res.transactions || [])) {
        let txJson;
        try { txJson = typeof p.tx_json === 'string' ? JSON.parse(p.tx_json) : p.tx_json; } catch { continue; }
        if (!txJson) continue;
        const matches = _matchTxOutputs(txJson, viewKeyScalar, spendPubPoint);
        for (const m of matches) {
          found.push({ txid: p.id_hash, amount: m.amount, height: 0, outputIndex: m.index, inPool: true });
        }
      }
      return found; // worked on this daemon
    } catch (err) {
      if (/daemon HTTP (403|404) \/get_transaction_pool/.test(err.message || '')) {
        mempoolRestrictedDaemons.add(daemonUrl);
        console.warn(`[Monero] mempool scan unavailable on restricted daemon ${daemonUrl}; disabling mempool probing there`);
      } else {
        console.warn(`[Monero] mempool scan via ${daemonUrl} failed: ${err.message}`);
      }
    }
  }
  return found; // mempool failures are non-fatal — empty is fine
}


async function securityAlert(message, fields = {}) {
  console.error(`[Monero SECURITY] ${message}`);
  const webhook = process.env.ALERT_WEBHOOK_URL;
  if (!webhook) return;
  try {
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `[Monero SECURITY] ${message}`, message, ...fields }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
}

// ─── Dedicated deposit-scan wallet-rpc ──────────────────────────────────────
// JSON-RPC against the dedicated instance (separate process from the main
// wallet-rpc — no wallet lock needed, only one wallet open at a time there).
async function depositRpc(method, params = {}, timeoutMs = 60000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${DEPOSIT_RPC_URL}/json_rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
      signal: controller.signal,
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    return data.result;
  } finally {
    clearTimeout(timeout);
  }
}

// Which wallet filename is currently open on the deposit-scan rpc.
// Only one wallet can be open per rpc instance, so concurrent mint polls
// ping-pong — each provisions its own wallet when it's their turn.
let _depositRpcCurrentWallet = null;

/**
 * One poll cycle on the dedicated deposit-scan wallet-rpc.
 * Provisions the view-only wallet on first use (generate or open), then
 * refresh + get_transfers — the wallet stays OPEN between cycles (no
 * open/close churn, no corruption path, main LP wallet untouched).
 * Returns a matching confirmed transfer or null. Throws on rpc failure so
 * the caller can fall back to daemon scanning.
 */
async function _pollDepositRpcOnce(depositAddress, lpViewKey, expectedAmountAtomic, { restoreHeight, toleranceBps, minConfirmations, walletName, walletPass }) {
  if (_depositRpcCurrentWallet !== walletName) {
    try { await depositRpc('close_wallet', {}); } catch { /* none open */ }
    try {
      await depositRpc('generate_from_keys', {
        filename: walletName,
        password: walletPass,
        address: depositAddress,
        viewkey: lpViewKey,
        restore_height: restoreHeight,
        autosave_current: true, // proper save → open_wallet works next cycle
      }, 180000);
      console.log('[Monero] Deposit-scan wallet generated on dedicated rpc');
    } catch (genErr) {
      const msg = genErr.message || '';
      if (msg.includes('already exists') || msg.includes('file_exists')) {
        try {
          await depositRpc('open_wallet', { filename: walletName, password: walletPass });
        } catch (openErr) {
          // Stale/corrupted deposit wallet file — disposable, regenerate
          console.warn(`[Monero] deposit wallet open failed (${openErr.message}) — deleting and regenerating`);
          try {
            const fs = await import('fs');
            for (const ext of ['', '.keys', '.address.txt']) {
              const p = `${DEPOSIT_WALLET_DIR}/${walletName}${ext}`;
              if (fs.existsSync(p)) fs.unlinkSync(p);
            }
          } catch {}
          await depositRpc('generate_from_keys', {
            filename: walletName, password: walletPass,
            address: depositAddress, viewkey: lpViewKey,
            restore_height: restoreHeight, autosave_current: true,
          }, 180000);
        }
      } else {
        throw genErr;
      }
    }
    _depositRpcCurrentWallet = walletName;
  }

  await depositRpc('refresh', {}, 120000);
  const heightRes = await depositRpc('get_height', {});
  const walletHeight = Number(heightRes.height || 0);
  const res = await depositRpc('get_transfers', { in: true, pool: true });

  // Log unconfirmed matches — detection only, never accepted (a dropped
  // pool tx must not trigger setMintReady).
  for (const t of (res.pool || [])) {
    const amt = BigInt(t.amount);
    const diff = amt > expectedAmountAtomic ? amt - expectedAmountAtomic : expectedAmountAtomic - amt;
    if (Number(diff * 10000n / expectedAmountAtomic) <= toleranceBps) {
      console.log(`[Monero] Deposit seen in mempool (unconfirmed): txid=${t.txid} amount=${amt}`);
    }
  }

  const confirmedMatches = [];
  for (const t of (res.in || [])) {
    if (restoreHeight && t.height < restoreHeight) continue;
    if (t.locked === true || Number(t.unlock_time || 0) !== 0 || t.double_spend_seen) {
      console.warn(`[Monero] Ignoring locked/suspicious deposit-rpc transfer: txid=${t.txid} locked=${t.locked} unlock_time=${t.unlock_time || 0} double_spend=${!!t.double_spend_seen}`);
      await securityAlert('locked/suspicious deposit-rpc transfer ignored', { txid: t.txid, locked: t.locked, unlockTime: t.unlock_time || 0 });
      continue;
    }
    const amt = BigInt(t.amount);
    const confirmations = Number(t.confirmations ?? Math.max(0, walletHeight - Number(t.height || 0)));
    console.log(`[Monero] deposit-rpc transfer: txid=${t.txid} amount=${amt} height=${t.height} confirmations=${confirmations}/${minConfirmations}`);
    if (amt < expectedAmountAtomic) {
      const shortfallBps = Number((expectedAmountAtomic - amt) * 10000n / expectedAmountAtomic);
      if (shortfallBps <= toleranceBps || toleranceBps === 0) {
        console.warn(`[Monero] Ignoring underpaid deposit: txid=${t.txid} amount=${amt} expected=${expectedAmountAtomic}`);
      }
      continue;
    }
    if (confirmations < minConfirmations) {
      console.log(`[Monero] Deposit awaiting confirmations: txid=${t.txid} ${confirmations}/${minConfirmations}`);
      continue;
    }
    confirmedMatches.push({ txid: t.txid, amount: amt, height: t.height, confirmations });
  }
  if (confirmedMatches.length > 1) {
    console.warn(`[Monero] Multiple matching deposit outputs detected — manual reconciliation required; refusing automatic set_mint_ready: ${confirmedMatches.map((t) => t.txid).join(',')}`);
    await securityAlert('multiple matching deposit outputs require manual reconciliation', { txids: confirmedMatches.map((t) => t.txid) });
    throw new Error('multiple matching deposit outputs require manual reconciliation');
  }
  if (confirmedMatches.length === 1) {
    const t = confirmedMatches[0];
    console.log(`[Monero] Deposit found via deposit-rpc: txid=${t.txid} amount=${t.amount} height=${t.height} confirmations=${t.confirmations}`);
    return t;
  }
  return null;
}


export function depositScanWalletName(depositAddress, viewKeyHex) {
  const { createHash } = require_crypto;
  const keyFingerprint = createHash('sha256').update(depositAddress + ':' + viewKeyHex).digest('hex').slice(0, 8);
  return 'deposit-' + depositAddress.slice(0, 12).replace(/[^a-zA-Z0-9]/g, '') + '-' + keyFingerprint;
}

// ESM-friendly cached crypto import used by helpers that are called from hot paths.
const require_crypto = await import('crypto');

/** Close and delete a disposable deposit-scan wallet. These wallets contain
 * only watch-only scan state; deleting them after terminal mints reduces the
 * amount of hot-wallet material retained on the LP host. */
export async function deleteDepositScanWallet(depositAddress, viewKeyHex) {
  if (!depositAddress || !viewKeyHex) return false;
  const walletName = depositScanWalletName(depositAddress, viewKeyHex);
  try {
    if (_depositRpcCurrentWallet === walletName) {
      await depositRpc('close_wallet', {}, 30000).catch(() => null);
      _depositRpcCurrentWallet = null;
    }
  } catch {}
  const fs = await import('fs');
  let deleted = false;
  for (const ext of ['', '.keys', '.address.txt']) {
    const p = `${DEPOSIT_WALLET_DIR}/${walletName}${ext}`;
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        deleted = true;
      }
    } catch {}
  }
  return deleted;
}

/**
 * Poll for an incoming transfer matching expected amount (within tolerance).
 * Creates a view-only wallet for the deposit address so the wallet can detect
 * outputs sent to that address. Mint deposits are LP-VIEWABLE: the deposit's
 * private view key is the per-mint lpSecret (lpPublicViewKey = lpSpendPub), so
 * pass it via `viewKeyHex` — no MONERO_VIEW_KEY needed.
 * Retries every `intervalMs` up to `maxWaitMs`.
 *
 * @param {bigint} expectedAmountAtomic
 * @param {Object} opts
 * @param {string} opts.depositAddress - deposit address to watch (required)
 * @param {string} opts.viewKeyHex - private view key for the deposit address (64-char hex, no 0x)
 * @param {number} opts.restoreHeight - block height to start scanning from
 * @param {number} opts.toleranceBps - amount tolerance (default 50 = 0.5%)
 * @param {number} opts.intervalMs - poll interval (default 10s)
 * @param {number} opts.maxWaitMs - give up after this long (default 10 min)
 * @param {Function} opts.shouldAbort - optional; return true to stop polling early
 *   (e.g. a deposit proof arrived via another channel). Returns null on abort.
 */
export async function pollForDeposit(expectedAmountAtomic, opts = {}) {
  const {
    depositAddress = null,
    viewKeyHex = null,
    restoreHeight = 0,
    toleranceBps = 0,            // logging proximity only — underpayment is never accepted
    minConfirmations = 10,
    intervalMs = 10000,          // 10s
    daemonScanIntervalMs = 60000,
    maxWaitMs = 600000,          // 10 min
    shouldAbort = null,
  } = opts;

  if (!depositAddress) {
    throw new Error('depositAddress is required for pollForDeposit');
  }

  const lpViewKey = viewKeyHex || process.env.MONERO_VIEW_KEY;
  if (!lpViewKey) {
    throw new Error('viewKeyHex not provided and MONERO_VIEW_KEY not configured — needed to scan deposit address');
  }

  // Wallet name must be unique per (address, viewkey) pair — legacy mints can
  // share an address prefix with a different view key, and reusing a wallet file
  // created for different keys causes 'does not correspond to .keys' corruption.
  const walletName = depositScanWalletName(depositAddress, lpViewKey);
  const walletPass = opts.walletPass || process.env.DEPOSIT_WALLET_PASSWORD || 'deposit-scan-password';

  // depositRpcOk: disable the deposit-rpc path after a failure so a dead
  // instance doesn't cost a timeout every cycle. poolLogged: one-shot
  // "seen in mempool" log to avoid spam.
  let depositRpcOk = true;
  let poolLogged = false;
  let daemonScannedUpTo = restoreHeight; // daemon-scan fallback cursor
  let lastDaemonScanFinishedAt = 0;
  const start = Date.now();
  let found = null;
  let depositCandidate = null;

  while (Date.now() - start < maxWaitMs) {
    if (shouldAbort && await shouldAbort()) {
      console.log('[Monero] pollForDeposit aborted — deposit verified via another channel');
      break;
    }
    try {
      // PRIMARY: dedicated deposit-scan wallet-rpc — refresh+get_transfers
      // every cycle at C++ speed. Separate instance: the main LP wallet is
      // never evicted and the reopen-corruption bug can't apply.
      if (!found && depositRpcOk) {
        try {
          found = await _pollDepositRpcOnce(depositAddress, lpViewKey, expectedAmountAtomic,
            { restoreHeight, toleranceBps, minConfirmations, walletName, walletPass });
        } catch (depErr) {
          console.warn('[Monero] deposit-rpc scan failed — daemon-scan fallback:', depErr.message);
          depositRpcOk = false; // don't pay a dead rpc's timeout every cycle
        }
      }

      // Mempool visibility — a deposit shows up here before it mines.
      // Detection only: a dropped pool tx must never trigger setMintReady.
      if (!found && !poolLogged) {
        try {
          const poolTxs = await scanMempoolViaDaemon(depositAddress, lpViewKey);
          for (const tx of poolTxs) {
            if (tx.amount == null) continue;
            const diff = tx.amount > expectedAmountAtomic
              ? tx.amount - expectedAmountAtomic
              : expectedAmountAtomic - tx.amount;
            if (Number(diff * 10000n / expectedAmountAtomic) <= toleranceBps) {
              console.log(`[Monero] Deposit seen in mempool (unconfirmed): txid=${tx.txid} amount=${tx.amount}`);
              poolLogged = true;
            }
          }
        } catch { /* mempool scan is best-effort */ }
      }

      // Fallback: only scan the daemon directly when the dedicated wallet-rpc
      // path is broken. This path performs Monero output math in JS and is
      // expensive on a small VPS, so throttle it even when it is the only
      // working path; one minute is still much faster than the ~2 minute block
      // interval that determines when newly sent XMR becomes confirmable.
      if (!found && lpViewKey && !depositRpcOk) {
        const scanDue = Date.now() - lastDaemonScanFinishedAt >= daemonScanIntervalMs;
        if (scanDue) {
          try {
            const tip = await getDaemonHeight();
            // Rescan a trailing 10-block window behind the cursor every cycle.
            // The tip can come from a source ahead of the daemon serving
            // get_block (remote nodes race), and a tx mining mid-scan lands in
            // an already-passed height — without overlap that block is never
            // revisited: permanent miss. 10 extra get_block calls/cycle is cheap.
            const scanFrom = Math.max(restoreHeight, daemonScannedUpTo - 10);
            console.log(`[Monero] daemon-scan check: tip=${tip} scanFrom=${scanFrom} daemonScannedUpTo=${daemonScannedUpTo} restoreHeight=${restoreHeight}`);
            if (tip > scanFrom) {
              console.log(`[Monero] daemon-scan running ${scanFrom}..${tip}...`);
              const daemonTxs = await scanDepositViaDaemon(depositAddress, lpViewKey, scanFrom, tip);
              console.log(`[Monero] daemon-scan done: ${daemonTxs.length} match(es)`);
              daemonScannedUpTo = tip + 1;
              const outputsByTx = new Map();
              for (const tx of daemonTxs) {
                if (!outputsByTx.has(tx.txid)) outputsByTx.set(tx.txid, []);
                outputsByTx.get(tx.txid).push(tx);
              }
              for (const tx of daemonTxs) {
                if (tx.amount == null) continue;
                console.log(`[Monero] daemon-scan transfer: txid=${tx.txid} amount=${tx.amount} height=${tx.height} unlock_time=${tx.unlockTime || 0}`);
                if (Number(tx.unlockTime || 0) !== 0) {
                  console.warn(`[Monero] Ignoring time-locked deposit: txid=${tx.txid} unlock_time=${tx.unlockTime}`);
                  await securityAlert('time-locked deposit ignored', { txid: tx.txid, unlockTime: tx.unlockTime });
                  continue;
                }
                if ((outputsByTx.get(tx.txid) || []).length !== 1) {
                  console.warn(`[Monero] Ignoring deposit tx with multiple matching outputs — manual reconciliation required: txid=${tx.txid}`);
                  continue;
                }
                if (tx.amount < expectedAmountAtomic) {
                  console.warn(`[Monero] Ignoring underpaid deposit: txid=${tx.txid} amount=${tx.amount} expected=${expectedAmountAtomic}`);
                  continue;
                }
                if (depositCandidate && depositCandidate.txid !== tx.txid) {
                  console.warn(`[Monero] Multiple deposit transactions match one address — manual reconciliation required; refusing automatic acceptance: ${depositCandidate.txid},${tx.txid}`);
                  await securityAlert('multiple deposit transactions require manual reconciliation', { txids: [depositCandidate.txid, tx.txid] });
                  depositCandidate = { ambiguous: true };
                  break;
                }
                depositCandidate = tx;
              }
              if (depositCandidate?.ambiguous) {
                // Keep scanning in future cycles, but never automatically ready a mint
                // while the deposit address has ambiguous multiple funding transactions.
              } else if (depositCandidate) {
                const confirmations = Math.max(0, tip - Number(depositCandidate.height || 0));
                if (confirmations >= minConfirmations) {
                  console.log(`[Monero] Deposit found via daemon scan: txid=${depositCandidate.txid} amount=${depositCandidate.amount} height=${depositCandidate.height} confirmations=${confirmations}`);
                  found = { ...depositCandidate, confirmations };
                } else {
                  console.log(`[Monero] Deposit awaiting confirmations: txid=${depositCandidate.txid} ${confirmations}/${minConfirmations}`);
                }
              }
            }
          } catch (scanErr) {
            console.warn('[Monero] daemon deposit scan failed:', scanErr.message);
          } finally {
            lastDaemonScanFinishedAt = Date.now();
          }
        }
      }
    } catch (err) {
      console.warn('[Monero] pollForDeposit error:', err.message);
    }

    if (found) break;

    await new Promise(r => setTimeout(r, intervalMs));
  }

  // No main-wallet restore needed — deposit wallets live on the dedicated
  // deposit-scan rpc instance, so the main LP wallet is never evicted.

  if (found) return found;
  if (shouldAbort && await shouldAbort()) return null; // aborted, not timed out
  throw new Error(`Deposit not found within ${maxWaitMs}ms (expected ~${expectedAmountAtomic} atomic units)`);
}

// ─── Idempotent burn payouts ────────────────────────────────────────────────
// Burn payouts must be crash-safe. `transfer` without do_not_relay both creates
// and broadcasts a transaction; retrying it after a timeout can therefore create
// a second distinct payment. These helpers separate local transaction construction
// from relaying. Rebuilding after a lost build response is safe because nothing
// was relayed; re-relaying saved metadata is safe because it is the same tx.

export async function buildPayout({ destination, amountAtomic, priority = 1, accountIndex = 0 }) {
  if (!WALLET_RPC_URL) throw new Error('MONERO_WALLET_RPC_URL not configured');
  return withWalletLock(async () => {
    const balRes = await walletRpc('get_balance', { account_index: accountIndex }, 1, 30000);
    const unlockedBalance = BigInt(balRes.unlocked_balance || 0);
    const needed = BigInt(amountAtomic);
    if (unlockedBalance < needed) {
      throw new Error(`Insufficient unlocked XMR: have ${unlockedBalance}, need ${needed}`);
    }
    const r = await walletRpc('transfer', {
      destinations: [{ address: destination, amount: Number(amountAtomic) }],
      account_index: accountIndex,
      priority,
      get_tx_key: true,
      get_tx_metadata: true,
      do_not_relay: true,
    }, 1, 300000);
    if (!r.tx_hash || !r.tx_key || !r.tx_metadata) {
      throw new Error('wallet-rpc transfer did not return tx_hash/tx_key/tx_metadata');
    }
    return {
      txHash: r.tx_hash,
      txKey: r.tx_key,
      txMetadata: r.tx_metadata,
      fee: String(r.fee || 0),
    };
  });
}

/** Relay previously-built transaction metadata. Repeating this call relays the
 * same transaction, never a new payment, so timeout recovery is idempotent. */
export async function relayPayout(txMetadata) {
  if (!txMetadata) throw new Error('missing payout tx metadata');
  return withWalletLock(() => walletRpc('relay_tx', { hex: txMetadata }, 1, 120000));
}

/** All outgoing/pending/pool transfers paying `amountAtomic` to `destination`. */
export async function findOutgoingTransfersTo(destination, amountAtomic, minHeight = 0) {
  return withWalletLock(async () => {
    const params = { out: true, pending: true, pool: true };
    if (minHeight > 0) {
      params.filter_by_height = true;
      params.min_height = Math.max(0, Math.floor(minHeight));
    }
    const r = await walletRpc('get_transfers', params, 1, 60000);
    const rows = [...(r.out || []), ...(r.pending || []), ...(r.pool || [])];
    const want = BigInt(amountAtomic);
    const seen = new Set();
    return rows.filter((t) => {
      const txid = t.txid || t.tx_hash;
      if (!txid || seen.has(txid)) return false;
      const match = (t.destinations || []).some((d) =>
        d.address === destination && BigInt(d.amount ?? t.amount ?? 0) === want
      ) || (!t.destinations && t.address === destination && BigInt(t.amount || 0) === want);
      if (!match) return false;
      seen.add(txid);
      return true;
    }).map((t) => ({
      txid: t.txid || t.tx_hash,
      amount: BigInt(t.amount || amountAtomic),
      height: Number(t.height || 0),
      confirmations: Number(t.confirmations || 0),
      locked: !!t.locked,
      unlockTime: Number(t.unlock_time || 0),
      doubleSpendSeen: !!t.double_spend_seen,
    }));
  });
}

export async function findOutgoingTo(destination, amountAtomic, minHeight = 0) {
  return (await findOutgoingTransfersTo(destination, amountAtomic, minHeight))[0] || null;
}

// ─── Sending XMR ────────────────────────────────────────────────────────────

/**
 * Send XMR to a destination address via monero-wallet-rpc.
 */
export async function sendXmr({ destination, amountAtomic, priority = 1, accountIndex = 0 }) {
  if (!WALLET_RPC_URL) {
    console.warn('[Monero] MONERO_WALLET_RPC_URL not set — skipping XMR send');
    return { txHash: null, txKey: null, sent: false };
  }
  return withWalletLock(() => _sendXmr({ destination, amountAtomic, priority, accountIndex }));
}

async function _sendXmr({ destination, amountAtomic, priority = 1, accountIndex = 0 }) {

  // Pre-flight balance check for better error messaging
  try {
    const balRes = await walletRpc('get_balance', { account_index: accountIndex });
    const totalBalance = BigInt(balRes.balance || 0);
    const unlockedBalance = BigInt(balRes.unlocked_balance || 0);
    const needed = BigInt(amountAtomic);

    if (totalBalance < needed) {
      const totalXmr = Number(totalBalance) / 1e12;
      const neededXmr = Number(needed) / 1e12;
      throw new Error(`Insufficient XMR: wallet has ${totalXmr.toFixed(6)} XMR total, need ${neededXmr.toFixed(6)} XMR. Fund the LP wallet.`);
    }

    if (unlockedBalance < needed) {
      const unlockedXmr = Number(unlockedBalance) / 1e12;
      const neededXmr = Number(needed) / 1e12;
      const lockedXmr = (Number(totalBalance) - Number(unlockedBalance)) / 1e12;
      throw new Error(`XMR locked: wallet has ${unlockedXmr.toFixed(6)} XMR unlocked (need ${neededXmr.toFixed(6)} XMR). ${lockedXmr.toFixed(6)} XMR is locked waiting for confirmations. Retry shortly.`);
    }
  } catch (e) {
    // If the pre-flight check itself fails (e.g. wallet busy), proceed to transfer
    // and let the actual error surface
    if (e.message.includes('Insufficient XMR') || e.message.includes('XMR locked')) {
      throw e;
    }
    console.warn('[Monero] Pre-flight balance check failed, proceeding to transfer:', e.message);
  }

  const destinations = [{
    address: destination,
    amount: Number(amountAtomic),
  }];

  const params = {
    destinations,
    account_index: accountIndex,
    priority,
    get_tx_key: true,
    get_tx_hex: true,
  };

  console.log(`[Monero] Sending ${amountAtomic} atomic units to ${destination}`);

  let res;
  try {
    res = await walletRpc('transfer', params);
  } catch (e) {
    const msg = e.message || String(e);
    const daemonRejected = msg.includes('transaction was rejected by daemon') || msg.includes('tx_rejected');
    if (!daemonRejected) throw e;

    // A regenerated/restored wallet cache can retain outputs whose key images
    // are already spent on-chain. monero-wallet-rpc then constructs a tx the
    // daemon necessarily rejects. Immediate retries reuse the same bad cache;
    // rescan_spent is the corrective operation before one bounded retry.
    console.warn('[Monero] daemon rejected transfer; running rescan_spent before one retry');
    try {
      await walletRpc('rescan_spent', {}, 1, 120000);
    } catch (rescanErr) {
      console.warn('[Monero] rescan_spent failed:', rescanErr.message);
    }
    await sleep(1000);
    res = await walletRpc('transfer', params);
  }

  console.log(`[Monero] Transfer broadcast: tx_hash=${res.tx_hash}`);
  return {
    txHash: res.tx_hash,
    txKey: res.tx_key,
    txBlob: res.tx_blob,
    fee: BigInt(res.fee),
    sent: true,
  };
}

/**
 * Sweep XMR from a mint deposit address to the LP's main wallet.
 * After MintFinalized, both secrets are known:
 *   - userSecret (revealed in MintFinalized event)
 *   - lpSecret (stored by LP server during provideLPKey)
 * The full private spend key = (userSecret + lpSecret) mod l
 * The view key = lpSecret (deposit is LP-viewable: view pub = lpSpendPub = lpSecret·G)
 *
 * @param {string} userSecretHex - user's secret from MintFinalized (0x-prefixed hex)
 * @param {string} lpSecretHex - LP's secret stored during provideLPKey (0x-prefixed hex)
 * @param {string} lpMainAddress - LP's main Monero address to sweep to
 * @param {number} restoreHeight - block height to start scanning from
 * @param {string} viewKeyLeHex - optional override for the deposit's private view
 *   key (64-char LE hex, no 0x). Default: lpSecret (new-scheme LP-viewable
 *   deposits). Legacy deposits used view=userPub → pass LE(userSecret); mixed
 *   legacy deposits used view=lpPublicViewKey → pass the corresponding private
 *   view key (e.g. MONERO_VIEW_KEY).
 * @returns {Promise<{swept: boolean, txHashes: string[], amount: bigint, balance: bigint}>}
 */
export async function sweepMintDeposit({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight = 0, depositHeight = 0, viewKeyLeHex = null }) {
  if (!WALLET_RPC_URL) {
    console.warn('[Monero] MONERO_WALLET_RPC_URL not set — skipping sweep');
    return { swept: false, txHashes: [], amount: 0n };
  }
  return withWalletLock(() => _sweepMintDeposit({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight, depositHeight, viewKeyLeHex }));
}

async function _sweepMintDeposit({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight, depositHeight, viewKeyLeHex }) {
  const ed = await import('@noble/ed25519');
  const { createHash } = await import('crypto');
  if (!ed.etc.sha512Sync) {
    ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
  }

  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;

  // Combine secrets: full_spend = (userSecret + lpSecret) mod l
  const userSecretBigInt = BigInt(userSecretHex) % ED25519_L;
  // LP secret is stored as raw bytes (big-endian hex), but scalarToPubKey in server.js
  // treats them as little-endian (reverses before BigInt). Reverse here to match.
  const lpSecretBytes = Buffer.from(lpSecretHex.replace(/^0x/, ''), 'hex');
  const lpSecretBigInt = BigInt('0x' + lpSecretBytes.reverse().toString('hex')) % ED25519_L;
  const combinedSpendScalar = (userSecretBigInt + lpSecretBigInt) % ED25519_L;

  // Convert scalar to little-endian hex for Monero
  const combinedSpendLe = combinedSpendScalar.toString(16).padStart(64, '0');
  // Monero expects little-endian byte order for keys
  const combinedSpendBytes = Buffer.from(combinedSpendLe, 'hex').reverse();
  const combinedSpendHex = combinedSpendBytes.toString('hex');

  // Derive the public spend key for address computation
  const G = ed.ExtendedPoint.BASE;
  const pubSpend = G.multiply(combinedSpendScalar);
  const pubSpendBytes = Buffer.from(pubSpend.toRawBytes());

  // Derive public view key. New-scheme mint deposits are LP-VIEWABLE: view pub =
  // lpSpendPub (= lpSecret·G), private view key = lpSecret. Legacy deposits used
  // view=userPub (private view key = LE(userSecret)) or view=lpPublicViewKey —
  // the caller passes viewKeyLeHex to cover those.
  const lpViewKeyLe = viewKeyLeHex || lpSecretHex.replace(/^0x/, '');
  const viewScalarBytes = Buffer.from(lpViewKeyLe, 'hex').reverse();
  const viewScalar = BigInt('0x' + viewScalarBytes.toString('hex')) % ED25519_L;
  const pubView = G.multiply(viewScalar);
  const pubViewBytes = Buffer.from(pubView.toRawBytes());

  // Compute Monero address
  const netByte = await resolveNetByte();
  const addrData = Buffer.concat([Buffer.from([netByte]), pubSpendBytes, pubViewBytes]);
  const checksum = Buffer.from(keccak_256(addrData)).slice(0, 4);

  // Base58 encode
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function base58Encode(data) {
    const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
    function encodeBlock(block) {
      let num = 0n;
      for (let i = 0; i < block.length; i++) num = num * 256n + BigInt(block[i]);
      let encoded = '';
      while (num > 0n) { encoded = ALPHABET[Number(num % 58n)] + encoded; num /= 58n; }
      while (encoded.length < ENCODED_BLOCK_SIZES[block.length]) encoded = '1' + encoded;
      return encoded;
    }
    let result = '';
    for (let i = 0; i < data.length; i += 8) result += encodeBlock(data.slice(i, i + 8));
    return result;
  }
  const depositAddress = base58Encode(Buffer.concat([addrData, checksum]));

  console.log(`[Monero] Sweep: deposit address ${depositAddress}`);
  console.log(`[Monero] Sweep: combined spend key derived (redacted)`);

  // Create wallet from keys
  const walletName = 'sweep-tmp';
  const walletPass = 'sweep';
  const fs = await import('fs');
  const walletDir = process.env.MONERO_WALLET_DIR || path.join(EVM_LP_SERVER_DIR, 'monero-wallets');

  // Compute restore height for wallet scanning.
  // depositHeight is the Monero block height where the deposit was found — use it
  // directly (with a small buffer) so we scan from before the deposit.
  // Fallback to daemonHeight - 1000 if no deposit height is known.
  let moneroRestoreHeight = 0;
  try {
    const daemonHeight = await getDaemonHeight();
    if (depositHeight && depositHeight > 0) {
      moneroRestoreHeight = Math.max(0, depositHeight - 10);
      console.log(`[Monero] generate_from_keys restore_height=${moneroRestoreHeight} (deposit height: ${depositHeight}, daemon: ${daemonHeight})`);
    } else {
      moneroRestoreHeight = Math.max(0, daemonHeight - 1000);
      console.log(`[Monero] generate_from_keys restore_height=${moneroRestoreHeight} (daemon: ${daemonHeight}, no deposit height — scanning 1000 blocks back)`);
    }
  } catch (e) {
    console.warn('[Monero] Could not fetch daemon height for wallet creation:', e.message);
  }

  // Delete old temp wallet files
  for (const ext of ['', '.keys', '.address.txt']) {
    const p = `${walletDir}/${walletName}${ext}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  try {
    try {
      await walletRpc('generate_from_keys', {
        filename: walletName,
        password: walletPass,
        address: depositAddress,
        spendkey: combinedSpendHex,
        viewkey: lpViewKeyLe,
        restore_height: moneroRestoreHeight,
      });
      walletOpened = true;
      console.log('[Monero] Sweep wallet created from keys');
    } catch (err) {
      if (err.message.includes('already exists') || err.message.includes('file_exists')) {
        await walletRpc('open_wallet', { filename: walletName, password: walletPass });
        walletOpened = true;
      } else {
        throw err;
      }
    }

    // Refresh to scan for incoming transactions using the Monero height
    console.log('[Monero] Refreshing sweep wallet...');
    try {
      const refreshRes = await walletRpc('refresh', { start_height: moneroRestoreHeight }, 3, 300000);
      console.log(`[Monero] Refresh complete: blocks_fetched=${refreshRes.blocks_fetched || 0}, transactions=${refreshRes.transactions_transferred || 0}, received_money=${refreshRes.received_money || false}`);
    } catch (err) {
      console.warn('[Monero] Refresh error during sweep:', err.message);
    }

    // Check balance
    const balanceRes = await walletRpc('get_balance', { account_index: 0 });
    const balance = BigInt(balanceRes.balance);
    const unlockedBalance = BigInt(balanceRes.unlocked_balance || 0);

    // Get current Monero height
    const heightRes = await walletRpc('get_height', {});
    const currentHeight = heightRes.height || 0;

    // Get incoming transfers to find the deposit tx
    const txs = await getIncomingTransfers({ minHeight: 0 });

    console.log(`[Monero] Sweep wallet: address=${depositAddress}, balance=${balance} atomic (${unlockedBalance} unlocked), transfers=${txs.length}, height=${currentHeight}, restore_height=${moneroRestoreHeight}`);

    if (txs.length === 0) {
      console.log(`[Monero] No deposit found in sweep wallet (current height: ${currentHeight}, restore height: ${moneroRestoreHeight})`);
      console.log(`[Monero]   Watching address: ${depositAddress}`);
      console.log(`[Monero]   Combined spend key derived (redacted)`);
      console.log(`[Monero]   View key derived (redacted)`);
      return { swept: false, txHashes: [], amount: 0n, balance };
    }

    const depositTx = txs[0];
    const confirmations = currentHeight - (depositTx.height || 0);
    const REQUIRED_CONFIRMATIONS = 10;

    console.log(`[Monero] Deposit: tx=${depositTx.txid}, block=${depositTx.height}, confirmations=${confirmations}/${REQUIRED_CONFIRMATIONS}, balance=${balance} atomic (${unlockedBalance} unlocked), current height=${currentHeight}`);

    if (unlockedBalance === 0n) {
      if (confirmations < REQUIRED_CONFIRMATIONS) {
        console.log(`[Monero] Cannot sweep — ${confirmations}/${REQUIRED_CONFIRMATIONS} confirmations. Need ${REQUIRED_CONFIRMATIONS - confirmations} more block(s).`);
      } else {
        console.log(`[Monero] Cannot sweep — balance is locked despite ${confirmations} confirmations. Locked: ${balance - unlockedBalance} atomic.`);
      }
      return { swept: false, txHashes: [], amount: 0n, balance };
    }

    // Sweep all funds to LP main address
    console.log(`[Monero] Sweeping ${unlockedBalance} atomic units to ${lpMainAddress}`);
    const sweepRes = await walletRpc('sweep_all', {
      address: lpMainAddress,
      account_index: 0,
      priority: 1,
      get_tx_keys: true,
    });

    const txHashes = Array.isArray(sweepRes.tx_hash_list) ? sweepRes.tx_hash_list : [sweepRes.tx_hash];
    const amount = BigInt(sweepRes.amount_list?.[0] || 0);
    console.log(`[Monero] Sweep complete: ${txHashes.length} tx(s), total ${amount} atomic units`);

    return { swept: true, txHashes, amount };
  } finally {
    // Always restore the main LP wallet
    console.log('[Monero] Restoring main LP wallet after sweep...');
    try {
      await walletRpc('close_wallet', {});
      walletOpened = false;
      // Clean up temp sweep wallet files to avoid corruption on next run
      const fs2 = await import('fs');
      for (const ext of ['', '.keys', '.address.txt']) {
        const p = `${walletDir}/sweep-tmp${ext}`;
        if (fs2.existsSync(p)) {
          try { fs2.unlinkSync(p); } catch {}
        }
      }
      await ensureWalletOpen();
    } catch (err) {
      console.warn('[Monero] Failed to restore main wallet after sweep:', err.message);
    }
  }
}

/**
 * Sweep XMR from a burn shared address back to the LP's main wallet.
 * Called when a BurnProposalDeclined event is seen on-chain — the user has
 * revealed their private spend key (userSecret) to recover their wsXMR,
 * and the LP can now combine it with their own secret to sweep the shared XMR.
 *
 * The shared burn address uses the USER's view key (not the LP's), so we
 * derive the user's private view key from their revealed spend key using
 * the same keccak256 derivation as the frontend (seedManager.js).
 *
 * @param {string} userSecretHex - user's private spend key from BurnProposalDeclined (0x-prefixed hex)
 * @param {string} lpSecretHex - LP's secret stored during proposeHash (0x-prefixed hex)
 * @param {string} lpMainAddress - LP's main Monero address to sweep to
 * @param {number} restoreHeight - Monero block height to start scanning from
 * @returns {Promise<{swept: boolean, txHashes: string[], amount: bigint}>}
 */
export async function sweepBurnShared({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight = 0 }) {
  if (!WALLET_RPC_URL) {
    console.warn('[Monero] MONERO_WALLET_RPC_URL not set — skipping burn sweep');
    return { swept: false, txHashes: [], amount: 0n };
  }
  return withWalletLock(() => _sweepBurnShared({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight }));
}

async function _sweepBurnShared({ userSecretHex, lpSecretHex, lpMainAddress, restoreHeight }) {
  const ed = await import('@noble/ed25519');
  const { createHash } = await import('crypto');
  if (!ed.etc.sha512Sync) {
    ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
  }

  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const G = ed.ExtendedPoint.BASE;

  // Combine secrets: full_spend = (userSecret + lpSecret) mod l
  const userSecretBigInt = BigInt(userSecretHex) % ED25519_L;
  const lpSecretBytes = Buffer.from(lpSecretHex.replace(/^0x/, ''), 'hex');
  const lpSecretBigInt = BigInt('0x' + lpSecretBytes.reverse().toString('hex')) % ED25519_L;
  const combinedSpendScalar = (userSecretBigInt + lpSecretBigInt) % ED25519_L;

  // Convert scalar to little-endian hex for Monero
  const combinedSpendLe = combinedSpendScalar.toString(16).padStart(64, '0');
  const combinedSpendBytes = Buffer.from(combinedSpendLe, 'hex').reverse();
  const combinedSpendHex = combinedSpendBytes.toString('hex');

  // Solana burn addresses deliberately use the user's spend key as the view
  // key as well (the program binds user_view_key == user_public_key). Therefore
  // the revealed user spend secret IS the private view key. Do not apply the
  // EVM keccak-derived-view-key convention here — that derives a different key
  // and makes the sweep wallet scan the wrong address.
  const userPrivateViewKey = userSecretBigInt;

  // Derive public keys
  const pubSpendBytes = Buffer.from(G.multiply(combinedSpendScalar).toRawBytes());
  const pubViewBytes = Buffer.from(G.multiply(userPrivateViewKey).toRawBytes());

  // Compute Monero address
  const netByte = await resolveNetByte();
  const addrData = Buffer.concat([Buffer.from([netByte]), pubSpendBytes, pubViewBytes]);
  const checksum = Buffer.from(keccak_256(addrData)).slice(0, 4);

  // Base58 encode
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function base58Encode(data) {
    const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
    function encodeBlock(block) {
      let num = 0n;
      for (let i = 0; i < block.length; i++) num = num * 256n + BigInt(block[i]);
      let encoded = '';
      while (num > 0n) { encoded = ALPHABET[Number(num % 58n)] + encoded; num /= 58n; }
      while (encoded.length < ENCODED_BLOCK_SIZES[block.length]) encoded = '1' + encoded;
      return encoded;
    }
    let result = '';
    for (let i = 0; i < data.length; i += 8) result += encodeBlock(data.slice(i, i + 8));
    return result;
  }
  const sharedAddress = base58Encode(Buffer.concat([addrData, checksum]));

  // User's private view key in little-endian hex for wallet creation.
  const userViewKeyLeHex = Buffer.from(
    userPrivateViewKey.toString(16).padStart(64, '0'),
    'hex'
  ).reverse().toString('hex');

  console.log(`[Monero] Burn Sweep: shared address ${sharedAddress}`);
  console.log(`[Monero] Burn Sweep: combined spend key derived (redacted)`);
  console.log(`[Monero] Burn Sweep: user view key derived (redacted)`);

  // Create wallet from keys
  const walletName = 'burn-sweep-tmp';
  const walletPass = 'sweep';
  const fs = await import('fs');
  const walletDir = process.env.MONERO_WALLET_DIR || path.join(EVM_LP_SERVER_DIR, 'monero-wallets');

  // Compute restore height
  let moneroRestoreHeight = 0;
  if (restoreHeight && restoreHeight > 0) {
    moneroRestoreHeight = Math.max(0, restoreHeight - 10);
  } else {
    try {
      const daemonHeight = await getDaemonHeight();
      moneroRestoreHeight = Math.max(0, daemonHeight - 1000);
    } catch (e) {
      console.warn('[Monero] Could not fetch daemon height for burn sweep:', e.message);
    }
  }

  // Delete old temp wallet files
  for (const ext of ['', '.keys', '.address.txt']) {
    const p = `${walletDir}/${walletName}${ext}`;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  let walletOpened = false;
  try {
    try {
      await walletRpc('generate_from_keys', {
        filename: walletName,
        password: walletPass,
        address: sharedAddress,
        spendkey: combinedSpendHex,
        viewkey: userViewKeyLeHex,
        restore_height: moneroRestoreHeight,
      });
      walletOpened = true;
      console.log('[Monero] Burn sweep wallet created from keys');
    } catch (err) {
      if (err.message.includes('already exists') || err.message.includes('file_exists')) {
        await walletRpc('open_wallet', { filename: walletName, password: walletPass });
        walletOpened = true;
      } else {
        throw err;
      }
    }

    // Refresh to scan for incoming transactions
    console.log('[Monero] Refreshing burn sweep wallet...');
    try {
      const refreshRes = await walletRpc('refresh', { start_height: moneroRestoreHeight }, 3, 300000);
      console.log(`[Monero] Burn sweep refresh: blocks_fetched=${refreshRes.blocks_fetched || 0}`);
    } catch (err) {
      console.warn('[Monero] Refresh error during burn sweep:', err.message);
    }

    // Check balance
    const balanceRes = await walletRpc('get_balance', { account_index: 0 });
    const balance = BigInt(balanceRes.balance || 0);
    const unlockedBalance = BigInt(balanceRes.unlocked_balance || 0);

    console.log(`[Monero] Burn sweep: balance=${balance} atomic (${unlockedBalance} unlocked)`);

    if (balance === 0n) {
      console.log('[Monero] Burn sweep: no balance found — XMR may not have been sent or is still confirming');
      return { swept: false, txHashes: [], amount: 0n, balance };
    }

    if (unlockedBalance === 0n) {
      console.log('[Monero] Burn sweep: balance is locked — waiting for confirmations');
      return { swept: false, txHashes: [], amount: 0n, balance };
    }

    // Sweep all funds to LP main address
    console.log(`[Monero] Burn sweeping ${unlockedBalance} atomic units to ${lpMainAddress}`);
    const sweepRes = await walletRpc('sweep_all', {
      address: lpMainAddress,
      account_index: 0,
      priority: 1,
      get_tx_keys: true,
    });

    const txHashes = Array.isArray(sweepRes.tx_hash_list) ? sweepRes.tx_hash_list : [sweepRes.tx_hash];
    const amount = BigInt(sweepRes.amount_list?.[0] || 0);
    console.log(`[Monero] Burn sweep complete: ${txHashes.length} tx(s), total ${amount} atomic units`);

    return { swept: true, txHashes, amount };
  } finally {
    console.log('[Monero] Restoring main LP wallet after burn sweep...');
    try {
      if (walletOpened) await walletRpc('close_wallet', {});
      // Clean up temp wallet files
      for (const ext of ['', '.keys', '.address.txt']) {
        const p = `${walletDir}/${walletName}${ext}`;
        if (fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
      }
      await ensureWalletOpen();
    } catch (err) {
      console.warn('[Monero] Failed to restore main wallet after burn sweep:', err.message);
    }
  }
}

// ─── Address Management ───────────────────────────────────────────────────────

/**
 * Get the primary address and list of subaddresses for an account.
 */
export async function getAddresses(accountIndex = 0) {
  const res = await walletRpc('get_address', { account_index: accountIndex });
  return {
    primary: res.address,
    addresses: res.addresses.map(a => ({
      address: a.address,
      label: a.label,
      index: a.address_index,
    })),
  };
}

/**
 * Create a new subaddress for receiving a deposit.
 * Returns { address, index }.
 */
export async function createSubaddress(accountIndex = 0, label = '') {
  const res = await walletRpc('create_address', {
    account_index: accountIndex,
    label,
  });
  return {
    address: res.address,
    index: res.address_index,
  };
}

// ─── Daemon Height ──────────────────────────────────────────────────────────

/**
 * Query monerod for current block height directly (bypasses wallet-rpc which
 * blocks while a wallet is loading/refreshing).
 */
export async function getDaemonHeight() {
  // First try via wallet RPC (uses the wallet's already-connected daemon)
  // Only trust it if the height is reasonable for Monero mainnet (> 1000000)
  // A freshly created unsynced wallet returns height 1
  try {
    const res = await walletRpc('get_height', {});
    const h = Number(res.height);
    if (h > 1000000) return h;
  } catch {}

  // Fall back to direct daemon queries
  for (const daemonUrl of DAEMON_URLS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(`${daemonUrl}/json_rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_info', params: {} }),
        signal: controller.signal,
      });
      const data = await res.json();
      if (data.error) throw new Error(`daemon error: ${JSON.stringify(data.error)}`);
      return Number(data.result.height);
    } catch (err) {
      console.warn(`[Monero] Daemon ${daemonUrl} failed: ${err.message}, trying next...`);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error('All Monero daemon URLs failed — check your internet connection or set MONERO_DAEMON_URLS in .env');
}

/**
 * Resolve a confirmed tx's block height via the daemon's /get_transactions.
 * Used to compute sweep restore heights when depositHeight wasn't persisted.
 * Returns 0 if the tx can't be found (in pool or all daemons failed).
 */
export async function getTxHeight(txid) {
  for (const daemonUrl of DAEMON_URLS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${daemonUrl}/get_transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txs_hashes: [txid], decode_as_json: false, prune: false }),
        signal: controller.signal,
      });
      const data = await res.json();
      const tx = data.txs && data.txs[0];
      if (tx && tx.block_height) return Number(tx.block_height);
      if (tx) return 0; // found but in pool — no height yet
    } catch (err) {
      console.warn(`[Monero] get_transactions via ${daemonUrl} failed: ${err.message}, trying next...`);
    } finally {
      clearTimeout(timeout);
    }
  }
  return 0;
}

// ─── Wallet Open ────────────────────────────────────────────────────────────

let walletOpened = false;
let _walletRpcProcess = null;
let _ensureWalletPromise = null; // Mutex: prevents concurrent ensureWalletOpen calls

// ─── Auto-start monero-wallet-rpc ───────────────────────────────────────────

async function checkWalletRpcReachable() {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(WALLET_RPC_URL + '/json_rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: '0', method: 'get_version', params: {} }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    return res.ok;
  } catch {
    return false;
  }
}

async function startWalletRpc() {
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (!loopbackHosts.has(WALLET_RPC_HOST)) {
    console.error(`[Monero] Refusing to auto-start wallet-rpc for non-loopback host ${WALLET_RPC_HOST}; run the remote wallet-rpc deliberately with authentication/firewalling`);
    return false;
  }
  if (_walletRpcProcess) {
    // Process already spawned — check if it's still alive
    if (_walletRpcProcess.exitCode === null && _walletRpcProcess.killed === false) {
      return true;
    }
    _walletRpcProcess = null;
  }

  const walletDir = process.env.MONERO_WALLET_DIR || path.join(EVM_LP_SERVER_DIR, 'monero-wallets');
  const daemonAddr = process.env.MONERO_DAEMON_ADDRESS || '127.0.0.1:18081';

  console.log(`[Monero] Starting monero-wallet-rpc on ${WALLET_RPC_HOST}:${WALLET_RPC_PORT}...`);
  console.log(`[Monero]   wallet-dir: ${walletDir}`);
  console.log(`[Monero]   daemon:     ${daemonAddr}`);

  try {
    const daemonSsl = process.env.MONERO_DAEMON_SSL || null;
    const daemonSslArgs = daemonSsl ? ['--daemon-ssl', daemonSsl] : [];
    const allowAnyCertArgs = process.env.MONERO_DAEMON_SSL_ALLOW_ANY_CERT === 'true' ? ['--daemon-ssl-allow-any-cert'] : [];
    const daemonIsLocal = /^(127\.0\.0\.1|localhost)(:|$)/.test(daemonAddr);
    const trustedDaemonArgs = daemonIsLocal ? ['--trusted-daemon'] : [];
    const networkArgs = ['stagenet', 'testnet'].includes(process.env.MONERO_NETWORK)
      ? [`--${process.env.MONERO_NETWORK}`]
      : [];
    _walletRpcProcess = spawn('monero-wallet-rpc', [
      ...networkArgs,
      '--wallet-dir', walletDir,
      '--rpc-bind-port', String(WALLET_RPC_PORT),
      '--rpc-bind-ip', WALLET_RPC_HOST,
      '--daemon-address', daemonAddr,
      ...trustedDaemonArgs,
      ...daemonSslArgs,
      ...allowAnyCertArgs,
      '--disable-rpc-login',
      '--non-interactive',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    _walletRpcProcess.stdout?.on('data', (data) => {
      const line = data.toString().trim();
      if (line) console.log(`[Monero RPC] ${line}`);
    });
    _walletRpcProcess.stderr?.on('data', (data) => {
      const line = data.toString().trim();
      if (line) console.log(`[Monero RPC] ${line}`);
    });
    _walletRpcProcess.on('exit', (code) => {
      console.warn(`[Monero] wallet-rpc process exited with code ${code}`);
      _walletRpcProcess = null;
      _walletRpcHealthy = false;
      walletOpened = false;
    });
  } catch (err) {
    console.error('[Monero] Failed to spawn monero-wallet-rpc:', err.message);
    console.error('[Monero] Is monero-wallet-rpc installed and in PATH?');
    return false;
  }

  // Wait for RPC to be ready (up to 2 minutes; remote daemon handshakes are slow)
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    if (await checkWalletRpcReachable()) {
      console.log('[Monero] wallet-rpc is ready');
      return true;
    }
  }

  console.error('[Monero] wallet-rpc did not become ready within 30s');
  return false;
}

export async function ensureWalletOpen() {
  if (walletOpened) return;
  // Mutex: if another call is already running, wait for it
  if (_ensureWalletPromise) return _ensureWalletPromise;
  _ensureWalletPromise = _ensureWalletOpen().finally(() => { _ensureWalletPromise = null; });
  return _ensureWalletPromise;
}

async function _ensureWalletOpen() {
  if (walletOpened) return;
  const walletName = process.env.MONERO_WALLET_NAME || 'lp-wallet';
  // SECURITY: no hardcoded fallback — see note in scanDepositAddress().
  const walletPass = process.env.MONERO_WALLET_PASSWORD;
  if (!walletPass) {
    throw new Error('MONERO_WALLET_PASSWORD not configured — refusing to use the old public default');
  }
  const walletDir = process.env.MONERO_WALLET_DIR || path.join(EVM_LP_SERVER_DIR, 'monero-wallets');

  // If wallet RPC is not reachable, try to start it automatically
  if (!(await checkWalletRpcReachable())) {
    console.warn('[Monero] Wallet RPC not reachable, auto-starting...');
    const started = await startWalletRpc();
    if (!started) {
      console.error('[Monero] Could not start wallet RPC. Mint scanning will fail.');
      return;
    }
  }

  // First check if a wallet is already open — but verify it's the CORRECT wallet
  // (a leftover view-only wallet from a previous mint scan could be open)
  try {
    const addrRes = await walletRpc('get_address', { account_index: 0 });
    const openAddr = addrRes.address;
    // Compute expected LP address from spend key to verify
    const expectedSpendKey = process.env.MONERO_SPEND_KEY;
    if (expectedSpendKey) {
      const ed = await import('@noble/ed25519');
      const { createHash } = await import('crypto');
      if (!ed.etc.sha512Sync) {
        ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
      }
      const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
      const spendBytes = Buffer.from(expectedSpendKey.replace(/^0x/, ''), 'hex').reverse();
      const spendScalar = BigInt('0x' + spendBytes.toString('hex')) % ED25519_L;
      const pubSpend = ed.ExtendedPoint.BASE.multiply(spendScalar);
      const pubSpendBytes = Buffer.from(pubSpend.toRawBytes());
      const viewKey = process.env.MONERO_VIEW_KEY;
      const viewBytes = Buffer.from(viewKey, 'hex').reverse();
      const viewLe = BigInt('0x' + viewBytes.toString('hex')) % ED25519_L;
      const pubView = ed.ExtendedPoint.BASE.multiply(viewLe);
      const pubViewBytes = Buffer.from(pubView.toRawBytes());
          const netByte = await resolveNetByte();
      const addrData = Buffer.concat([Buffer.from([netByte]), pubSpendBytes, pubViewBytes]);
      const checksum = Buffer.from(keccak_256(addrData)).slice(0, 4);
      const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      function base58Encode(data) {
        const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
        function encodeBlock(block) {
          let num = 0n;
          for (let i = 0; i < block.length; i++) num = num * 256n + BigInt(block[i]);
          let encoded = '';
          while (num > 0n) { encoded = ALPHABET[Number(num % 58n)] + encoded; num /= 58n; }
          while (encoded.length < ENCODED_BLOCK_SIZES[block.length]) encoded = '1' + encoded;
          return encoded;
        }
        let result = '';
        for (let i = 0; i < data.length; i += 8) result += encodeBlock(data.slice(i, i + 8));
        return result;
      }
      const expectedAddr = base58Encode(Buffer.concat([addrData, checksum]));
      if (openAddr === expectedAddr) {
        walletOpened = true;
        console.log('[Monero] Correct LP wallet already open');
        return;
      }
      console.log('[Monero] Wrong wallet open, closing and opening LP wallet...');
      await walletRpc('close_wallet', {});
    } else {
      // No spend key to verify — assume the open wallet is correct
      walletOpened = true;
      console.log('[Monero] Wallet already open');
      return;
    }
  } catch (e) {
    // get_address failed — no wallet open, proceed to open one
    // No wallet open, proceed to open one
  }

  // Try opening existing wallet
  try {
    await walletRpc('open_wallet', { filename: walletName, password: walletPass });
    walletOpened = true;
    console.log('[Monero] Wallet opened:', walletName);
    return;
  } catch (err) {
    console.warn('[Monero] open_wallet failed, trying to regenerate from keys...');
  }

  // open_wallet failed (cache corruption bug in 0.18.4.5)
  // Delete the cache file and retry
  try {
    const fs = await import('fs');
    const cachePath = `${walletDir}/${walletName}`;
    if (fs.existsSync(cachePath)) {
      fs.unlinkSync(cachePath);
      console.log('[Monero] Deleted corrupted wallet cache file');
    }
    await walletRpc('open_wallet', { filename: walletName, password: walletPass });
    walletOpened = true;
    console.log('[Monero] Wallet opened after cache deletion:', walletName);
    return;
  } catch (err) {
    console.warn('[Monero] open_wallet still failed after cache deletion, regenerating from keys...');
  }

  // Last resort: regenerate from keys
  const spendKey = process.env.MONERO_SPEND_KEY;
  const viewKey = process.env.MONERO_VIEW_KEY;
  if (!spendKey || !viewKey) {
    console.error('[Monero] Cannot regenerate wallet: MONERO_SPEND_KEY, MONERO_VIEW_KEY not set in .env');
    walletOpened = true; // Mark as opened to stop retrying
    return;
  }

  // Derive the correct Monero address from private keys using direct scalar multiplication
  const { createHash } = await import('crypto');
  const ed = await import('@noble/ed25519');
  if (!ed.etc.sha512Sync) {
    ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
  }
  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const G = ed.ExtendedPoint.BASE;
  function scalarToPubKey(scalarHex) {
    const le = Buffer.from(scalarHex, 'hex').reverse();
    const s = BigInt('0x' + le.toString('hex')) % ED25519_L;
    return Buffer.from(G.multiply(s).toRawBytes());
  }
  const pubSpend = scalarToPubKey(spendKey);
  const pubView = scalarToPubKey(viewKey);
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
  function base58Encode(data) {
    function encodeBlock(block) {
      let num = 0n;
      for (let i = 0; i < block.length; i++) num = num * 256n + BigInt(block[i]);
      let encoded = '';
      while (num > 0n) { encoded = ALPHABET[Number(num % 58n)] + encoded; num /= 58n; }
      while (encoded.length < ENCODED_BLOCK_SIZES[block.length]) encoded = '1' + encoded;
      return encoded;
    }
    let result = '';
    for (let i = 0; i < data.length; i += 8) result += encodeBlock(data.slice(i, i + 8));
    return result;
  }
  const netByte = await resolveNetByte();
  const addrData = Buffer.concat([Buffer.from([netByte]), pubSpend, pubView]);
  const checksum = Buffer.from(keccak_256(addrData)).slice(0, 4);
  const address = base58Encode(Buffer.concat([addrData, checksum]));

  try {
    // Delete old wallet files before regenerating
    const fs = await import('fs');
    for (const ext of ['', '.keys', '.address.txt']) {
      const p = `${walletDir}/${walletName}${ext}`;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    // Get current height for a sensible restore_height (avoids scanning from genesis)
    let restoreHeight = 3607954;
    try {
      const daemonHeight = await getDaemonHeight();
      restoreHeight = Math.max(0, daemonHeight - Number(process.env.MONERO_WALLET_RESTORE_BLOCKS || 1000));
    } catch {}
    await walletRpc('generate_from_keys', {
      filename: walletName,
      password: walletPass,
      address,
      spendkey: spendKey,
      viewkey: viewKey,
      restore_height: restoreHeight,
    });
    walletOpened = true;
    console.log('[Monero] Wallet regenerated from keys:', walletName);
  } catch (err) {
    // "Wallet already exists" means a concurrent call already created it — just open it
    if (err.message.includes('already exists') || err.message.includes('file_exists')) {
      try {
        await walletRpc('open_wallet', { filename: walletName, password: walletPass });
        walletOpened = true;
        console.log('[Monero] Wallet opened (already existed):', walletName);
        return;
      } catch (openErr) {
        // Wallet might already be open in RPC — check if we can use it
        try {
          await walletRpc('get_balance', {});
          walletOpened = true;
          console.log('[Monero] Wallet already open in RPC:', walletName);
          return;
        } catch {}
        console.error('[Monero] Failed to open existing wallet:', openErr.message);
      }
    }
    console.error('[Monero] Failed to regenerate wallet from keys:', err.message);
    walletOpened = false; // Don't mark as opened — allow retry on next call
  }
}

// ─── Health Check ─────────────────────────────────────────────────────────────

export function isWalletConfigured() {
  return !!WALLET_RPC_URL;
}

export function isWalletRpcHealthy() {
  return _walletRpcHealthy === true;
}

// Auto-open wallet on first import if RPC URL is configured
if (WALLET_RPC_URL) {
  ensureWalletOpen().catch(err => {
    console.warn('[Monero] Failed to auto-open wallet:', err.message);
  });
}
