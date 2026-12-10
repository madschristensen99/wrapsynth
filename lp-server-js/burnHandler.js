// burnHandler.js — LP-side burn operations for WrapSynth
// Handles: listen for BurnRequested → proposeHash → finalizeBurn

import crypto from 'crypto';
import * as ethers from 'ethers';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeSecretHash } from './commitment.js';
import { withTimeout } from './nonceManager.js';
import * as moneroWallet from './moneroWallet.js';
import { sweepBurnShared } from './moneroWallet.js';
import * as moneroCrypto from './moneroCrypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Create a per-chain burn handler. Each chain gets isolated state:
 * its own pendingBurns map, burn secrets file, nonce manager,
 * provider, and log-scan chunk size. Shared: the Monero
 * wallet RPC (serialized by moneroWallet's global wallet lock).
 *
 * ctx = {
 *   key, provider, wallet, hub, hubAddress,
 *   nonce (createNonceManager), burnSecretsFile, logChunkSize
 * }
 */
export function createBurnHandler(ctx) {
const CHAIN = ctx.key;
const LTAG = `[${CHAIN}]`;
const provider = ctx.provider;
const wallet = ctx.wallet;
let hubContract = ctx.hub;
const pendingBurns = new Map(); // requestId -> burn state object
const BURN_SECRETS_FILE = ctx.burnSecretsFile;
const LOG_QUERY_CHUNK = ctx.logChunkSize || 900;
// Chain-scoped aliases — call sites below stay unchanged.
const getNextNonce = () => ctx.nonce.getNextNonce();
const resetNonceCache = () => ctx.nonce.resetNonceCache();

// ─── Config ─────────────────────────────────────────────────────────────────
const AUTO_PROCESS_BURNS = (process.env.AUTO_PROCESS_BURNS || 'true').toLowerCase() !== 'false';
const BURN_PROPOSE_DELAY_MS = parseInt(process.env.BURN_PROPOSE_DELAY_MS || '5000', 10);
const BURN_FINALIZE_DELAY_MS = parseInt(process.env.BURN_FINALIZE_DELAY_MS || '30000', 10);
const MONERO_WALLET_RPC_URL = process.env.MONERO_WALLET_RPC_URL || null;

// Default LP Ed25519 public keys (hex, 32 bytes, 0x prefix optional)
// Random per-burn keys are generated when these are unset.
const DEFAULT_LP_PUBLIC_SPEND_KEY = process.env.BURN_LP_PUBLIC_SPEND_KEY || null;
const DEFAULT_LP_PUBLIC_VIEW_KEY = process.env.BURN_LP_PUBLIC_VIEW_KEY || null;
const DEFAULT_LP_PRIVATE_SPEND_KEY = process.env.BURN_LP_PRIVATE_SPEND_KEY || null;


// Chunk wide eth_getLogs scans — each chain's RPC caps ranges differently.
// Retries on rate-limit errors and paces chunks to stay under the limit.
const LOG_CHUNK_DELAY_MS = 150;
async function queryFilterChunked(contract, filter, fromBlock, toBlock) {
  const events = [];
  for (let start = fromBlock; start <= toBlock; start += LOG_QUERY_CHUNK) {
    const end = Math.min(start + LOG_QUERY_CHUNK - 1, toBlock);
    let retries = 5;
    while (true) {
      try {
        events.push(...await contract.queryFilter(filter, start, end));
        break;
      } catch (err) {
        const rateLimited = err.message?.includes('rate limit')
          || err.code === 'UNKNOWN_ERROR' || err.code === 'BAD_DATA';
        if (!rateLimited || --retries === 0) throw err;
        await new Promise(r => setTimeout(r, 2000));
      }
    }
    await new Promise(r => setTimeout(r, LOG_CHUNK_DELAY_MS));
  }
  return events;
}

// Public Base RPCs intermittently return transient 403/archive errors even for
// receipt polling immediately after broadcast. tx.wait() treats the first such
// response as fatal; poll receipts ourselves and retry until the timeout.
async function waitForReceiptResilient(txHash, label, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const receipt = await withTimeout(
        provider.getTransactionReceipt(txHash),
        15000,
        `${label} receipt poll`
      );
      if (receipt) {
        if (receipt.status === 0) {
          const err = new Error(`${label} reverted in block ${receipt.blockNumber}`);
          err.receipt = receipt;
          throw err;
        }
        return receipt;
      }
    } catch (err) {
      if (err.receipt) throw err;
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  const suffix = lastErr ? `; last RPC error: ${lastErr.message}` : '';
  throw new Error(`${label} confirmation timed out after ${timeoutMs}ms${suffix}`);
}

// ─── Burn Secret Persistence ─────────────────────────────────────────────────

function loadBurnSecrets() {
  try {
    if (fs.existsSync(BURN_SECRETS_FILE)) {
      return JSON.parse(fs.readFileSync(BURN_SECRETS_FILE, 'utf8'));
    }
  } catch (err) {
    console.warn(`[${CHAIN}][Burn] Could not load lp-burn-secrets.json:`, err.message);
  }
  return {};
}

function saveBurnSecrets(secrets) {
  try {
    fs.writeFileSync(BURN_SECRETS_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 });
    try { fs.chmodSync(BURN_SECRETS_FILE, 0o600); } catch { /* best-effort on non-POSIX hosts */ }
  } catch (err) {
    console.warn(`[${CHAIN}][Burn] Could not save lp-burn-secrets.json:`, err.message);
  }
}

function persistBurnSecret(reqIdHex, burn) {
  const secrets = loadBurnSecrets();
  secrets[reqIdHex] = {
    secret: burn.secret,
    secretHash: burn.secretHash,
    lpPublicSpendKey: burn.lpPublicSpendKey,
    lpPublicViewKey: burn.lpPublicViewKey,
    sharedAddress: burn.sharedAddress,
    moneroTxHash: burn.moneroTxHash,
    moneroTxKey: burn.moneroTxKey,
    moneroTxMetadata: burn.moneroTxMetadata,
    moneroTxFee: burn.moneroTxFee,
    payoutState: burn.payoutState,
    payoutScanHeight: burn.payoutScanHeight,
    payoutError: burn.payoutError,
    xmrAmount: burn.xmrAmount,
    wsxmrAmount: burn.wsxmrAmount,
    user: burn.user,
    lpVault: burn.lpVault,
    claimCommitment: burn.claimCommitment,
    userPublicKey: burn.userPublicKey,
    userViewKey: burn.userViewKey,
    state: burn.state,
    proposeTxHash: burn.proposeTxHash,
    finalizeTxHash: burn.finalizeTxHash,
    createdAt: burn.createdAt,
    updatedAt: Date.now(),
  };
  saveBurnSecrets(secrets);
}

function updateBurnSecretState(reqIdHex, state, extra = {}) {
  const secrets = loadBurnSecrets();
  if (secrets[reqIdHex]) {
    secrets[reqIdHex].state = state;
    secrets[reqIdHex].updatedAt = Date.now();
    Object.assign(secrets[reqIdHex], extra);
    saveBurnSecrets(secrets);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function hexToBytes(hex) {
  hex = hex.replace(/^0x/, '');
  if (hex.length % 2 !== 0) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}

function bytesToHex(bytes) {
  return '0x' + Buffer.from(bytes).toString('hex');
}

function normalizeHex32(val) {
  if (!val) return null;
  let h = val.toString().replace(/^0x/, '');
  if (h.length !== 64) return null;
  return '0x' + h;
}

/**
 * Build/persist/relay the exact same burn payout transaction. This state
 * machine is the duplicate-payment defense: a timeout after a broadcast can
 * never cause a fresh `transfer` because construction uses `do_not_relay` and
 * only the persisted tx metadata is relayed.
 */
async function ensureBurnPayout(reqIdHex, burn, sharedAddress, amountAtomic) {
  if (!moneroWallet.isWalletConfigured()) {
    throw new Error('MONERO_WALLET_RPC_URL not configured');
  }
  if (!sharedAddress) throw new Error('missing shared burn address');
  amountAtomic = BigInt(amountAtomic);

  // Rehydrate payout fields after a restart; older ledgers may only have a hash.
  if (burn.payoutState === null || burn.payoutState === undefined) {
    const saved = loadBurnSecrets()[reqIdHex] || {};
    for (const k of ['moneroTxHash', 'moneroTxKey', 'moneroTxMetadata', 'moneroTxFee', 'payoutState', 'payoutScanHeight', 'payoutError']) {
      if ((burn[k] === null || burn[k] === undefined || burn[k] === 0) && saved[k] !== undefined) burn[k] = saved[k];
    }
  }
  if (burn.payoutState === 'relayed' && burn.moneroTxHash) {
    return { txHash: burn.moneroTxHash, sent: true, relayed: true };
  }
  // Legacy entries only persisted a hash after broadcast returned. Treat those
  // as relayed; entries with no hash are recovered by scanning below.
  if (burn.moneroTxHash && !burn.payoutState) {
    burn.payoutState = 'relayed';
    updateBurnSecretState(reqIdHex, burn.state, { payoutState: 'relayed' });
    return { txHash: burn.moneroTxHash, sent: true, relayed: true };
  }
  if (burn.payoutState === 'built-invalid') {
    if (process.env.ALLOW_REBUILD !== reqIdHex) {
      throw new Error(`payout is built-invalid; manual review required (ALLOW_REBUILD=${reqIdHex} to override)`);
    }
    console.warn(`[${CHAIN}][Burn] ALLOW_REBUILD override accepted for ${reqIdHex} — rebuilding payout`);
    burn.payoutState = 'none';
    burn.moneroTxHash = null;
    burn.moneroTxKey = null;
    burn.moneroTxMetadata = null;
    updateBurnSecretState(reqIdHex, burn.state, {
      payoutState: 'none', moneroTxHash: null, moneroTxKey: null, moneroTxMetadata: null,
    });
  }
  if (burn.payoutInFlight) throw new Error('payout state machine already in flight');
  burn.payoutInFlight = true;

  const persistPayout = (state, extra = {}) => {
    burn.payoutState = state;
    Object.assign(burn, extra);
    updateBurnSecretState(reqIdHex, burn.state, { payoutState: state, ...extra });
  };

  try {
    if (!burn.payoutScanHeight) {
      burn.payoutScanHeight = Math.max(0, await moneroWallet.getDaemonHeight().catch(() => 0) - 5);
      updateBurnSecretState(reqIdHex, burn.state, { payoutScanHeight: burn.payoutScanHeight });
    }
    const scanFrom = Math.max(0, Number(burn.payoutScanHeight || 0) - 5);
    const findProof = async (expectedTxid = null) => {
      const matches = await moneroWallet.findOutgoingTransfersTo(sharedAddress, amountAtomic, scanFrom).catch(() => []);
      return matches.find((t) => !expectedTxid || t.txid === expectedTxid) || null;
    };

    let state = burn.payoutState || 'none';
    if (state === 'none' || state === 'building') {
      const existing = await findProof(burn.moneroTxHash || null);
      if (existing) {
        persistPayout('relayed', { moneroTxHash: existing.txid, payoutError: null });
        console.warn(`[${CHAIN}][Burn] Adopted existing outgoing payout for ${reqIdHex}: ${existing.txid}`);
        return { txHash: existing.txid, sent: true, relayed: true };
      }
      persistPayout('building', { payoutScanHeight: burn.payoutScanHeight });
      const built = await moneroWallet.buildPayout({ destination: sharedAddress, amountAtomic });
      persistPayout('built', {
        moneroTxHash: built.txHash,
        moneroTxKey: built.txKey,
        moneroTxMetadata: built.txMetadata,
        moneroTxFee: built.fee,
        payoutError: null,
      });
      console.log(`[${CHAIN}][Burn] Payout built locally for ${reqIdHex}: ${built.txHash}`);
      state = 'built';
    }

    if (state === 'built') {
      try {
        await moneroWallet.relayPayout(burn.moneroTxMetadata);
        persistPayout('relayed', { payoutError: null });
        console.log(`[${CHAIN}][Burn] XMR payout relayed for ${reqIdHex}: ${burn.moneroTxHash}`);
        return { txHash: burn.moneroTxHash, sent: true, relayed: true };
      } catch (relayErr) {
        const proof = await findProof(burn.moneroTxHash);
        if (proof) {
          persistPayout('relayed', { payoutError: null });
          console.warn(`[${CHAIN}][Burn] Payout visible after relay uncertainty for ${reqIdHex}: ${burn.moneroTxHash}`);
          return { txHash: burn.moneroTxHash, sent: true, relayed: true };
        }
        const msg = relayErr.message || String(relayErr);
        if (/double spend|double_spend|tx spent/i.test(msg)) {
          persistPayout('built-invalid', { payoutError: msg });
          console.error(`[${CHAIN}][Burn] CRITICAL: payout ${burn.moneroTxHash} reports double spend; automatic rebuild disabled`);
        } else {
          updateBurnSecretState(reqIdHex, burn.state, { payoutError: msg });
          burn.payoutError = msg;
        }
        throw relayErr;
      }
    }

    throw new Error(`unexpected payout state ${state}`);
  } finally {
    burn.payoutInFlight = false;
  }
}

// ─── XMR Send Retry ─────────────────────────────────────────────────────────
// Retry the burn XMR send every 30s while the burn stays PROPOSED on-chain.
// A single-shot retry is not enough: the LP wallet may be funded minutes after
// the first failure (e.g. operator top-up), and the commit deadline is ~2h.
const XMR_SEND_RETRY_MS = 30000;
const XMR_SEND_MAX_ATTEMPTS = 240; // 240 × 30s = 2h ≈ BURN_COMMIT_TIMEOUT_BLOCKS

function scheduleXmrSendRetry(reqIdHex, burn, sharedAddress, attempt = 1) {
  setTimeout(async () => {
    if (burn.state !== 'proposed' || (burn.payoutState === 'relayed' && burn.moneroTxHash)) return;
    try {
      console.log(`[${CHAIN}][Burn] Retrying XMR payout for ${reqIdHex} (attempt ${attempt}/${XMR_SEND_MAX_ATTEMPTS})...`);
      const xmrAmountAtomic = BigInt(burn.xmrAmount);
      const result = await ensureBurnPayout(reqIdHex, burn, sharedAddress, xmrAmountAtomic);
      updateBurnSecretState(reqIdHex, 'proposed', { moneroTxHash: result.txHash, error: null });
      console.log(`[${CHAIN}][Burn] XMR retry payout relayed for ${reqIdHex}: txHash=${result.txHash}`);
    } catch (retryErr) {
      console.error(`[${CHAIN}][Burn] XMR retry ${attempt} failed for ${reqIdHex}:`, retryErr.message);
      updateBurnSecretState(reqIdHex, 'proposed', { error: retryErr.message });
      if (burn.state === 'proposed' && burn.payoutState !== 'relayed' && attempt < XMR_SEND_MAX_ATTEMPTS) {
        scheduleXmrSendRetry(reqIdHex, burn, sharedAddress, attempt + 1);
      } else if (attempt >= XMR_SEND_MAX_ATTEMPTS) {
        console.error(`[${CHAIN}][Burn] Gave up sending XMR for ${reqIdHex} after ${XMR_SEND_MAX_ATTEMPTS} attempts`);
      }
    }
  }, XMR_SEND_RETRY_MS);
}

// ─── Burn State Machine ─────────────────────────────────────────────────────

class BurnState {
  constructor(requestId, user, lpVault, wsxmrAmount, xmrAmount, claimCommitment, userPublicKey, userViewKey) {
    this.requestId = requestId;
    this.user = user;
    this.lpVault = lpVault;
    this.wsxmrAmount = wsxmrAmount.toString();
    this.xmrAmount = xmrAmount.toString();
    this.claimCommitment = claimCommitment;
    this.userPublicKey = userPublicKey;
    this.userViewKey = userViewKey;
    this.createdAt = Date.now();
    this.state = 'requested'; // requested | proposed | committed | finalized | slashed | cancelled
    this.secret = null;
    this.secretHash = null;
    this.lpPublicSpendKey = null;
    this.lpPublicViewKey = null;
    this.proposeTxHash = null;
    this.finalizeTxHash = null;
    this.moneroTxHash = null;
    this.moneroTxKey = null;
    this.moneroTxMetadata = null;
    this.moneroTxFee = null;
    this.payoutState = null; // none/building/built/relayed/built-invalid
    this.payoutScanHeight = 0;
    this.payoutError = null;
    this.payoutInFlight = false;
    this.sharedAddress = null;
    this.error = null;
  }
}

// ─── Core Operations ──────────────────────────────────────────────────────────

/**
 * Handle a BurnRequested event.
 * Generates secret, optionally sends XMR, calls proposeHash on-chain.
 */
async function handleBurnRequest(requestId, user, lpVault, wsxmrAmount, xmrAmount, claimCommitment, userPublicKey, userViewKey) {
  const reqIdHex = ethers.hexlify(requestId);

  if (lpVault.toLowerCase() !== wallet.address.toLowerCase()) {
    console.log(`[${CHAIN}][Burn] BurnRequested ${reqIdHex} — not our vault, ignoring`);
    return;
  }

  console.log(`[${CHAIN}][Burn] BurnRequested ${reqIdHex}`);
  console.log(`  User: ${user}`);
  console.log(`  wsxmrAmount: ${wsxmrAmount.toString()}`);
  console.log(`  xmrAmount: ${xmrAmount.toString()}`);

  if (pendingBurns.has(reqIdHex)) {
    console.log(`[${CHAIN}][Burn] Already tracking ${reqIdHex}`);
    return;
  }

  const burn = new BurnState(reqIdHex, user, lpVault, wsxmrAmount, xmrAmount, claimCommitment, userPublicKey, userViewKey);
  pendingBurns.set(reqIdHex, burn);

  if (!AUTO_PROCESS_BURNS) {
    console.log(`[${CHAIN}][Burn] AUTO_PROCESS_BURNS is off — skipping auto-propose`);
    return;
  }

  try {
    await processPropose(reqIdHex);
  } catch (err) {
    console.error(`[${CHAIN}][Burn] Auto-propose failed for ${reqIdHex}:`, err.message);
    burn.error = err.message;
  }
}

/**
 * Execute proposeHash for a tracked burn request.
 */
async function processPropose(reqIdHex, customKeys = {}) {
  const burn = pendingBurns.get(reqIdHex);
  if (!burn) throw new Error(`Unknown burn request: ${reqIdHex}`);
  if (burn.state !== 'requested') throw new Error(`Burn ${reqIdHex} is not in 'requested' state`);

  // ─── 1. Generate LP Ed25519 secret (used for both spend key and EVM commitment) ─
  // The same secret serves as:
  //   - LP's Ed25519 private spend key → lpPublicSpendKey = secret · G
  //   - EVM secret → secretHash = keccak256(secret · G), revealed in finalizeBurn
  // This ensures combineSpendKeys(userSecret, lpSecret) produces the correct
  // combined private key for the shared Monero address.
  const ed = await import('@noble/ed25519');
  const { createHash } = await import('crypto');
  if (!ed.etc.sha512Sync) {
    ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
  }
  const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const G = ed.ExtendedPoint.BASE;

  // Read scalar as big-endian (matching EVM/Solidity uint256 and computeSecretHash)
  function scalarToPubKeyBE(scalarBytes) {
    const s = BigInt('0x' + Buffer.from(scalarBytes).toString('hex')) % ED25519_L;
    return Buffer.from(G.multiply(s).toRawBytes());
  }

  let secret, lpPublicSpendKey, lpPublicViewKey;
  if (burn.secret && burn.lpPublicSpendKey && burn.lpPublicViewKey) {
    // Recovery/retry path: reuse the persisted secret so a crash or nonce failure
    // after generation cannot strand the burn with an unknown secret.
    secret = hexToBytes(burn.secret);
    lpPublicSpendKey = normalizeHex32(burn.lpPublicSpendKey);
    lpPublicViewKey = normalizeHex32(burn.lpPublicViewKey);
  } else if (customKeys.lpPrivateSpendKey) {
    secret = hexToBytes(customKeys.lpPrivateSpendKey);
    lpPublicSpendKey = '0x' + scalarToPubKeyBE(secret).toString('hex');
    if (customKeys.lpPublicViewKey) {
      lpPublicViewKey = normalizeHex32(customKeys.lpPublicViewKey);
    } else if (process.env.MONERO_VIEW_KEY) {
      const viewPriv = Buffer.from(process.env.MONERO_VIEW_KEY, 'hex');
      lpPublicViewKey = '0x' + scalarToPubKeyBE(viewPriv).toString('hex');
    } else {
      throw new Error('LP view key not available — set MONERO_VIEW_KEY or provide lpPublicViewKey');
    }
  } else if (DEFAULT_LP_PRIVATE_SPEND_KEY) {
    secret = hexToBytes(DEFAULT_LP_PRIVATE_SPEND_KEY);
    lpPublicSpendKey = '0x' + scalarToPubKeyBE(secret).toString('hex');
    if (DEFAULT_LP_PUBLIC_VIEW_KEY) {
      lpPublicViewKey = normalizeHex32(DEFAULT_LP_PUBLIC_VIEW_KEY);
    } else if (process.env.MONERO_VIEW_KEY) {
      const viewPriv = Buffer.from(process.env.MONERO_VIEW_KEY, 'hex');
      lpPublicViewKey = '0x' + scalarToPubKeyBE(viewPriv).toString('hex');
    } else {
      throw new Error('LP view key not available — set BURN_LP_PUBLIC_VIEW_KEY or MONERO_VIEW_KEY');
    }
    if (DEFAULT_LP_PUBLIC_SPEND_KEY && normalizeHex32(DEFAULT_LP_PUBLIC_SPEND_KEY) !== lpPublicSpendKey) {
      console.warn(`[${CHAIN}][Burn] BURN_LP_PUBLIC_SPEND_KEY does not match derived key from BURN_LP_PRIVATE_SPEND_KEY — using derived key`);
    }
  } else {
    secret = crypto.randomBytes(32);
    lpPublicSpendKey = '0x' + scalarToPubKeyBE(secret).toString('hex');
    if (process.env.MONERO_VIEW_KEY) {
      const viewPriv = Buffer.from(process.env.MONERO_VIEW_KEY, 'hex');
      lpPublicViewKey = '0x' + scalarToPubKeyBE(viewPriv).toString('hex');
    } else {
      const viewSecret = crypto.randomBytes(32);
      lpPublicViewKey = '0x' + scalarToPubKeyBE(viewSecret).toString('hex');
    }
  }

  burn.lpPublicSpendKey = lpPublicSpendKey;
  burn.lpPublicViewKey = lpPublicViewKey;

  // ─── 2. Use user's public keys from the BurnRequested event ───────────────
  // The user's actual Ed25519 public spend key (not the commitment hash) and
  // public view key are needed to compute the shared Monero address.
  // The shared address uses the user's view key so the user can scan for it.
  if (!burn.userPublicKey || burn.userPublicKey === ethers.ZeroHash) {
    throw new Error(`User public key not available for ${reqIdHex} — must be passed in BurnRequested event`);
  }
  if (!burn.userViewKey || burn.userViewKey === ethers.ZeroHash) {
    throw new Error(`User view key not available for ${reqIdHex} — must be passed in BurnRequested event`);
  }
  const userPublicKeyHex = ethers.hexlify(burn.userPublicKey);
  const userViewKeyHex = ethers.hexlify(burn.userViewKey);
  console.log(`[${CHAIN}][Burn] User public spend key: ${userPublicKeyHex}`);
  console.log(`[${CHAIN}][Burn] User public view key: ${userViewKeyHex}`);

  // ─── 3. Compute shared Monero deposit address ──────────────────────────────
  // Combined spend key = user_pub_spend + LP_pub_spend (Ed25519 point addition)
  // View key = user's public view key (so user can scan with their private view key)
  let sharedAddress = null;
  try {
    sharedAddress = await moneroCrypto.computeBurnAddress(userPublicKeyHex, userViewKeyHex, lpPublicSpendKey);
    burn.sharedAddress = sharedAddress;
    console.log(`[${CHAIN}][Burn] Shared Monero address: ${sharedAddress}`);
  } catch (err) {
    console.warn(`[${CHAIN}][Burn] Could not compute shared address:`, err.message);
  }

  // ─── 4. Compute EVM commitment from the same secret ──────────────────────────
  const { secretHash } = await computeSecretHash(secret);

  console.log(`[${CHAIN}][Burn] Generated secret for ${reqIdHex}`);
  console.log(`[${CHAIN}][Burn] secretHash: ${secretHash}`);

  burn.secret = bytesToHex(secret);
  burn.secretHash = secretHash;

  // Persist before broadcasting. The secret is not useful to anyone until
  // proposeHash lands, but persistence makes nonce/RPC failures recoverable.
  persistBurnSecret(reqIdHex, burn);

  // ─── 5. Call proposeHash on-chain FIRST (before sending XMR) ───────────────
  // This ensures if the tx reverts, no XMR is sent to an unproposed shared address.
  // Retry nonce-expired broadcasts after resyncing the nonce cache: beta operations
  // sometimes use the same key in operator scripts outside this daemon.
  console.log(`[${CHAIN}][Burn] Calling proposeHash(${reqIdHex}, ${secretHash}, ...)`);
  let tx = null;
  let lastProposeErr = null;
  let proposeAlreadyConfirmed = false;
  for (let attempt = 1; attempt <= 5 && !tx && !proposeAlreadyConfirmed; attempt++) {
    try {
      const proposeNonce = await getNextNonce();
      tx = await withTimeout(
        hubContract.proposeHash(reqIdHex, secretHash, lpPublicSpendKey, lpPublicViewKey, { nonce: proposeNonce }),
        60000,
        'proposeHash broadcast'
      );
    } catch (err) {
      lastProposeErr = err;
      const nonceErr = err.code === 'NONCE_EXPIRED' || /nonce (too low|has already been used)/i.test(err.message || '');
      if (nonceErr && attempt < 5) {
        console.warn(`[${CHAIN}][Burn] proposeHash nonce conflict (attempt ${attempt}/5) — resyncing nonce`);
        resetNonceCache();
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }

      // Public RPCs are load-balanced and can briefly evaluate estimateGas
      // against a pre-BurnRequested chain view even though the event was seen
      // through another backend. That produces InvalidStatus (0xf525e320)
      // despite the request being valid. Re-read status and retry only while
      // the request still reads REQUESTED; do not retry a genuinely terminal
      // or already-proposed burn.
      const revertData = err.data || err.error?.data || err.info?.error?.data || err.transaction?.data || '';
      const invalidStatus = revertData === '0xf525e320' || /InvalidStatus/i.test(err.errorName || err.reason || err.message || '');
      if (invalidStatus && attempt < 5) {
        let onchainStatus = null;
        let onchainSecretHash = null;
        try {
          const burnReq = await hubContract.getBurnRequest(reqIdHex);
          onchainStatus = Number(burnReq.status);
          onchainSecretHash = burnReq.secretHash;
        } catch (statusErr) {
          console.warn(`[${CHAIN}][Burn] Could not re-read status after InvalidStatus: ${statusErr.message}`);
        }
        // estimateGas can also report InvalidStatus when a prior broadcast did
        // reach the chain but the wallet/RPC response was lost. If the exact
        // secretHash is already proposed, treat that as success and continue
        // to the XMR-send step instead of abandoning the burn.
        if (onchainStatus === 2 && onchainSecretHash?.toLowerCase?.() === secretHash.toLowerCase()) {
          console.warn(`[${CHAIN}][Burn] proposeHash already confirmed on-chain for ${reqIdHex} — continuing without rebroadcast`);
          proposeAlreadyConfirmed = true;
          break;
        }
        if (onchainStatus !== null && onchainStatus !== 1) throw err;
        console.warn(`[${CHAIN}][Burn] proposeHash InvalidStatus while request still reads REQUESTED (attempt ${attempt}/5) — retrying after RPC sync delay`);
        await new Promise(r => setTimeout(r, 8000));
        continue;
      }
      throw err;
    }
  }
  if (!tx && !proposeAlreadyConfirmed) throw lastProposeErr || new Error('proposeHash broadcast failed');
  if (tx) {
    console.log(`[${CHAIN}][Burn] proposeHash tx: ${tx.hash}`);
    const receipt = await waitForReceiptResilient(tx.hash, 'proposeHash confirmation', 120000);
    console.log(`[${CHAIN}][Burn] proposeHash confirmed in block ${receipt.blockNumber}`);
    burn.proposeTxHash = tx.hash;
  } else {
    console.log(`[${CHAIN}][Burn] proposeHash confirmation already visible on-chain for ${reqIdHex}`);
  }

  burn.state = 'proposed';
  persistBurnSecret(reqIdHex, burn);

  // ─── 6. Send XMR to the shared Monero address (after proposeHash confirms) ──
  if (sharedAddress && moneroWallet.isWalletConfigured()) {
    try {
      const xmrAmountAtomic = BigInt(burn.xmrAmount);
      console.log(`[${CHAIN}][Burn] Sending XMR to shared address ${sharedAddress} ...`);
      const result = await ensureBurnPayout(reqIdHex, burn, sharedAddress, xmrAmountAtomic);
      burn.moneroTxHash = result.txHash;
      console.log(`[${CHAIN}][Burn] XMR payout relayed: txHash=${result.txHash}`);
      updateBurnSecretState(reqIdHex, 'proposed', { moneroTxHash: result.txHash, error: null });
    } catch (xmrErr) {
      console.error(`[${CHAIN}][Burn] XMR payout failed for ${reqIdHex}:`, xmrErr.message);
      burn.error = xmrErr.message;
      updateBurnSecretState(reqIdHex, 'proposed', { error: xmrErr.message });
      // Retrying is safe even after uncertain relay outcomes: only the persisted
      // transaction metadata is ever relayed, never a freshly built second payment.
      console.log(`[${CHAIN}][Burn] Will retry XMR payout for ${reqIdHex} every 30s while proposed...`);
      scheduleXmrSendRetry(reqIdHex, burn, sharedAddress);
      // XMR send failed but proposeHash already confirmed — the burn is proposed on-chain
      // LP's XMR is not sent yet; user will not confirm lock and burn will eventually be resolved
      return;
    }
  } else if (moneroWallet.isWalletConfigured()) {
    console.warn(`[${CHAIN}][Burn] Shared address could not be computed — skipping XMR send`);
  } else {
    console.warn(`[${CHAIN}][Burn] MONERO_WALLET_RPC_URL not configured — skipping XMR send`);
  }
}

/**
 * Handle BurnCommitted event (user called confirmMoneroLock).
 * Auto-finalize if enabled.
 */
async function handleBurnCommitted(requestId) {
  const reqIdHex = ethers.hexlify(requestId);
  console.log(`[${CHAIN}][Burn] BurnCommitted ${reqIdHex}`);

  const burn = pendingBurns.get(reqIdHex);
  if (!burn) {
    console.log(`[${CHAIN}][Burn] No tracked burn for ${reqIdHex} (may have missed BurnRequested event)`);
    return;
  }

  burn.state = 'committed';
  updateBurnSecretState(reqIdHex, 'committed');

  if (!AUTO_PROCESS_BURNS) {
    console.log(`[${CHAIN}][Burn] AUTO_PROCESS_BURNS is off — skipping auto-finalize`);
    return;
  }

  try {
    await processFinalize(reqIdHex);
  } catch (err) {
    console.error(`[${CHAIN}][Burn] Auto-finalize failed for ${reqIdHex}:`, err.message);
    burn.error = err.message;
  }
}

/**
 * Execute the burn reveal+settle for a tracked burn.
 *
 * Uses the two-transaction split (revealBurnSecret → settleBurn) instead of the
 * combined finalizeBurn: the secret only appears in calldata of a tx that cannot
 * revert on vault accounting, so a settlement failure can never leak it. If the
 * secret was already revealed on-chain (e.g. restart between the two txs), the
 * reveal step is skipped and we go straight to settleBurn.
 */
async function processFinalize(reqIdHex) {
  const burn = pendingBurns.get(reqIdHex);
  if (!burn) throw new Error(`Unknown burn request: ${reqIdHex}`);
  if (burn.state !== 'proposed' && burn.state !== 'committed' && burn.state !== 'revealed') {
    throw new Error(`Burn ${reqIdHex} must be in 'proposed', 'committed' or 'revealed' state`);
  }
  if (!burn.secret) throw new Error(`Secret not available for ${reqIdHex}`);

  // Check on-chain state — skip the reveal if the secret is already stored.
  let alreadyRevealed = false;
  try {
    const burnReq = await hubContract.getBurnRequest(reqIdHex);
    alreadyRevealed = burnReq.revealedSecret && burnReq.revealedSecret !== ethers.ZeroHash;
  } catch (err) {
    console.warn(`[${CHAIN}][Burn] Could not read burn state for ${reqIdHex}: ${err.shortMessage || err.message}`);
  }

  // Defense in depth: never newly reveal the LP half of the shared spend key
  // until the exact persisted payout transaction has been relayed and proven
  // visible. If the secret is already on-chain, settling remains safe and is
  // the only recovery path, so the gate applies only before a fresh reveal.
  if (!alreadyRevealed && process.env.SKIP_BURN_XMR_SEND !== '1') {
    if (!moneroWallet.isWalletConfigured()) {
      throw new Error(`Refusing to reveal burn ${reqIdHex}: MONERO_WALLET_RPC_URL not configured`);
    }
    if (!burn.sharedAddress && burn.userPublicKey && burn.userViewKey && burn.lpPublicSpendKey) {
      burn.sharedAddress = await moneroCrypto.computeBurnAddress(
        ethers.hexlify(burn.userPublicKey),
        ethers.hexlify(burn.userViewKey),
        burn.lpPublicSpendKey
      );
    }
    const amountAtomic = BigInt(burn.xmrAmount);
    await ensureBurnPayout(reqIdHex, burn, burn.sharedAddress, amountAtomic);
    if (burn.payoutState !== 'relayed' || !burn.moneroTxHash) {
      throw new Error(`Refusing to reveal burn ${reqIdHex}: payout state is ${burn.payoutState || 'none'}`);
    }
    let proven = false;
    if (burn.moneroTxKey && burn.sharedAddress) {
      const proof = await moneroWallet.checkTxKey(burn.moneroTxHash, burn.moneroTxKey, burn.sharedAddress).catch(() => null);
      proven = !!proof && proof.received >= amountAtomic && (proof.inPool || proof.confirmations > 0);
    }
    if (!proven) {
      const scanHeight = Math.max(0, Number(burn.payoutScanHeight || 0) - 5);
      const matches = await moneroWallet.findOutgoingTransfersTo(burn.sharedAddress, amountAtomic, scanHeight).catch(() => []);
      proven = matches.some((t) => t.txid === burn.moneroTxHash);
    }
    if (!proven) {
      throw new Error(`Refusing to reveal burn ${reqIdHex}: payout ${burn.moneroTxHash} is not visible in pool/chain yet`);
    }
  } else if (!alreadyRevealed) {
    console.warn(`[${CHAIN}][Burn] SKIP_BURN_XMR_SEND=1 — revealing without payout proof (test mode)`);
  }

  if (!alreadyRevealed) {
    // Step 1: reveal the secret. This tx only checks status/deadline/secret — it
    // cannot revert on vault accounting, so the secret is never stranded in a
    // failed settlement tx.
    const revealNonce = await getNextNonce();
    console.log(`[${CHAIN}][Burn] Calling revealBurnSecret(${reqIdHex}, ...) nonce: ${revealNonce}`);
    const revealTx = await hubContract.revealBurnSecret(reqIdHex, burn.secret, { nonce: revealNonce });
    console.log(`[${CHAIN}][Burn] revealBurnSecret tx: ${revealTx.hash}`);
    const revealReceipt = await waitForReceiptResilient(revealTx.hash, 'revealBurnSecret confirmation', 120000);
    console.log(`[${CHAIN}][Burn] revealBurnSecret confirmed in block ${revealReceipt.blockNumber}`);
    burn.state = 'revealed';
  } else {
    console.log(`[${CHAIN}][Burn] ${reqIdHex} already revealed on-chain — skipping to settleBurn`);
  }

  // Step 2: settle. Oracle-free — settlement pays par off the threshold
  // locked at request time, no price freshness gate.
  const settleNonce = await getNextNonce();
  console.log(`[${CHAIN}][Burn] Calling settleBurn(${reqIdHex}) nonce: ${settleNonce}`);
  const tx = await hubContract.settleBurn(reqIdHex, { nonce: settleNonce });

  console.log(`[${CHAIN}][Burn] settleBurn tx: ${tx.hash}`);
  const receipt = await waitForReceiptResilient(tx.hash, 'settleBurn confirmation', 120000);
  console.log(`[${CHAIN}][Burn] settleBurn confirmed in block ${receipt.blockNumber}`);

  burn.state = 'finalized';
  burn.finalizeTxHash = tx.hash;
  updateBurnSecretState(reqIdHex, 'finalized', { finalizeTxHash: tx.hash });
}

/**
 * Handle BurnFinalized event.
 */
async function handleBurnFinalized(requestId, secret, rewardPaid) {
  const reqIdHex = ethers.hexlify(requestId);
  console.log(`[${CHAIN}][Burn] BurnFinalized ${reqIdHex}`);
  console.log(`  Secret: <redacted>`);
  console.log(`  Reward: ${rewardPaid.toString()} raw collateral units`);

  const burn = pendingBurns.get(reqIdHex);
  if (burn) {
    burn.state = 'finalized';
    burn.finalizeTxHash = 'event'; // we saw it via event
  }
  updateBurnSecretState(reqIdHex, 'finalized');
}

/**
 * Handle BurnCancelled or BurnAborted event.
 */
async function handleBurnCancelled(requestId) {
  const reqIdHex = ethers.hexlify(requestId);
  console.log(`[${CHAIN}][Burn] BurnCancelled/Aborted ${reqIdHex}`);
  const burn = pendingBurns.get(reqIdHex);
  if (burn) burn.state = 'cancelled';
  updateBurnSecretState(reqIdHex, 'cancelled');
}

/**
 * Handle BurnProposalDeclined event.
 * The user has called resolveDeclinedProposal with their userSecret (private spend key)
 * to recover their wsXMR. The userSecret is emitted in the event.
 * The LP can now combine userSecret with their own lpSecret to sweep the shared XMR.
 */
async function handleBurnProposalDeclined(requestId, userSecret) {
  const reqIdHex = ethers.hexlify(requestId);
  console.log(`[${CHAIN}][Burn] BurnProposalDeclined ${reqIdHex}`);
  console.log(`  userSecret: ${userSecret.slice(0, 10)}...`);

  // Look up the burn in pendingBurns or persisted secrets
  let burn = pendingBurns.get(reqIdHex);
  if (!burn) {
    // Try to load from persisted secrets
    const secrets = loadBurnSecrets();
    const saved = secrets[reqIdHex];
    if (saved) {
      burn = saved;
      console.log(`[${CHAIN}][Burn] Found persisted burn secret for ${reqIdHex}`);
    }
  }

  if (!burn || !burn.secret) {
    console.warn(`[${CHAIN}][Burn] No LP secret found for ${reqIdHex} — cannot sweep shared XMR`);
    return;
  }

  // Mark as cancelled in state
  if (pendingBurns.has(reqIdHex)) {
    pendingBurns.get(reqIdHex).state = 'cancelled';
  }
  updateBurnSecretState(reqIdHex, 'declined', { userSecret: userSecret });

  // Sweep the shared XMR back to the LP's main wallet
  if (!moneroWallet.isWalletConfigured()) {
    console.warn(`[${CHAIN}][Burn] MONERO_WALLET_RPC_URL not configured — cannot sweep shared XMR for ${reqIdHex}`);
    return;
  }

  try {
    const lpMainAddress = process.env.MONERO_LP_ADDRESS || (await moneroWallet.getAddresses()).primary;
    if (!lpMainAddress) {
      console.error(`[${CHAIN}][Burn] Could not determine LP main address for sweep`);
      return;
    }

    console.log(`[${CHAIN}][Burn] Sweeping shared XMR for ${reqIdHex} to ${lpMainAddress}...`);
    const result = await sweepBurnShared({
      userSecretHex: userSecret,
      lpSecretHex: burn.secret,
      lpMainAddress,
      restoreHeight: 0, // Will scan from 1000 blocks back
    });

    if (result.swept) {
      console.log(`[${CHAIN}][Burn] XMR sweep succeeded for ${reqIdHex}: ${result.txHashes.length} tx(s), ${result.amount} atomic units`);
      updateBurnSecretState(reqIdHex, 'swept', {
        sweepTxHashes: result.txHashes,
        sweepAmount: result.amount.toString(),
      });
    } else {
      console.warn(`[${CHAIN}][Burn] XMR sweep not completed for ${reqIdHex} — may need manual sweep later`);
      // Retry after 2 minutes (XMR may need more confirmations)
      setTimeout(async () => {
        console.log(`[${CHAIN}][Burn] Retrying XMR sweep for ${reqIdHex}...`);
        try {
          const retryResult = await sweepBurnShared({
            userSecretHex: userSecret,
            lpSecretHex: burn.secret,
            lpMainAddress,
            restoreHeight: 0,
          });
          if (retryResult.swept) {
            console.log(`[${CHAIN}][Burn] XMR retry sweep succeeded for ${reqIdHex}`);
            updateBurnSecretState(reqIdHex, 'swept', {
              sweepTxHashes: retryResult.txHashes,
              sweepAmount: retryResult.amount.toString(),
            });
          } else {
            console.warn(`[${CHAIN}][Burn] XMR retry sweep still not ready for ${reqIdHex}`);
          }
        } catch (retryErr) {
          console.error(`[${CHAIN}][Burn] XMR retry sweep failed for ${reqIdHex}:`, retryErr.message);
        }
      }, 120000);
    }
  } catch (err) {
    console.error(`[${CHAIN}][Burn] XMR sweep failed for ${reqIdHex}:`, err.message);
    updateBurnSecretState(reqIdHex, 'declined', { sweepError: err.message });
  }
}

/**
 * Handle BurnSlashed event.
 * The user has called claimSlashedCollateral with their userSecret (private spend key)
 * after the LP failed to finalize a COMMITTED burn. The userSecret is emitted in the
 * event — the LP combines it with its own lpSecret to sweep the shared XMR back.
 * A zero userSecret means the slash came from the liquidation path (the liquidator
 * does not know the user's key half) — nothing to sweep.
 */
async function handleBurnSlashed(requestId, userSecret) {
  const reqIdHex = ethers.hexlify(requestId);
  console.log(`[${CHAIN}][Burn] BurnSlashed ${reqIdHex}`);
  console.log(`  userSecret: ${userSecret.slice(0, 10)}...`);

  if (!userSecret || userSecret === ethers.ZeroHash) {
    console.log(`[${CHAIN}][Burn] BurnSlashed ${reqIdHex} has no userSecret (liquidation path) — nothing to sweep`);
    return;
  }

  // Look up the burn in pendingBurns or persisted secrets
  let burn = pendingBurns.get(reqIdHex);
  if (!burn) {
    // Try to load from persisted secrets
    const secrets = loadBurnSecrets();
    const saved = secrets[reqIdHex];
    if (saved) {
      burn = saved;
      console.log(`[${CHAIN}][Burn] Found persisted burn secret for ${reqIdHex}`);
    }
  }

  if (!burn || !burn.secret) {
    console.warn(`[${CHAIN}][Burn] No LP secret found for ${reqIdHex} — cannot sweep shared XMR`);
    return;
  }

  // Mark as slashed in state
  if (pendingBurns.has(reqIdHex)) {
    pendingBurns.get(reqIdHex).state = 'slashed';
  }
  updateBurnSecretState(reqIdHex, 'slashed', { userSecret: userSecret });

  // Sweep the shared XMR back to the LP's main wallet
  if (!moneroWallet.isWalletConfigured()) {
    console.warn(`[${CHAIN}][Burn] MONERO_WALLET_RPC_URL not configured — cannot sweep shared XMR for ${reqIdHex}`);
    return;
  }

  try {
    const lpMainAddress = process.env.MONERO_LP_ADDRESS || (await moneroWallet.getAddresses()).primary;
    if (!lpMainAddress) {
      console.error(`[${CHAIN}][Burn] Could not determine LP main address for sweep`);
      return;
    }

    console.log(`[${CHAIN}][Burn] Sweeping shared XMR for ${reqIdHex} to ${lpMainAddress}...`);
    const result = await sweepBurnShared({
      userSecretHex: userSecret,
      lpSecretHex: burn.secret,
      lpMainAddress,
      restoreHeight: 0, // Will scan from 1000 blocks back
    });

    if (result.swept) {
      console.log(`[${CHAIN}][Burn] XMR sweep succeeded for ${reqIdHex}: ${result.txHashes.length} tx(s), ${result.amount} atomic units`);
      updateBurnSecretState(reqIdHex, 'swept', {
        sweepTxHashes: result.txHashes,
        sweepAmount: result.amount.toString(),
      });
    } else {
      console.warn(`[${CHAIN}][Burn] XMR sweep not completed for ${reqIdHex} — may need manual sweep later`);
      // Retry after 2 minutes (XMR may need more confirmations)
      setTimeout(async () => {
        console.log(`[${CHAIN}][Burn] Retrying XMR sweep for ${reqIdHex}...`);
        try {
          const retryResult = await sweepBurnShared({
            userSecretHex: userSecret,
            lpSecretHex: burn.secret,
            lpMainAddress,
            restoreHeight: 0,
          });
          if (retryResult.swept) {
            console.log(`[${CHAIN}][Burn] XMR retry sweep succeeded for ${reqIdHex}`);
            updateBurnSecretState(reqIdHex, 'swept', {
              sweepTxHashes: retryResult.txHashes,
              sweepAmount: retryResult.amount.toString(),
            });
          } else {
            console.warn(`[${CHAIN}][Burn] XMR retry sweep still not ready for ${reqIdHex}`);
          }
        } catch (retryErr) {
          console.error(`[${CHAIN}][Burn] XMR retry sweep failed for ${reqIdHex}:`, retryErr.message);
        }
      }, 120000);
    }
  } catch (err) {
    console.error(`[${CHAIN}][Burn] XMR sweep failed for ${reqIdHex}:`, err.message);
    updateBurnSecretState(reqIdHex, 'slashed', { sweepError: err.message });
  }
}

// ─── Event Listener Setup ───────────────────────────────────────────────────

function attachEventListeners() {
  const hub = ctx.hub;

  // Extra ABI fragments the main server may not have included.
  // We create a new contract instance with the merged ABI so burn events decode properly.
  const burnAbi = [
    'event BurnRequested(bytes32 indexed requestId, address indexed user, address indexed lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 rewardCollateral, bytes32 claimCommitment, bytes32 userPublicKey, bytes32 userViewKey)',
    'event HashProposed(bytes32 indexed requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey)',
    'event BurnCommitted(bytes32 indexed requestId, uint256 deadline)',
    'event BurnFinalized(bytes32 indexed requestId, bytes32 secret, uint256 rewardPaid)',
    'event BurnSecretRevealed(bytes32 indexed requestId, bytes32 secret)',
    'event BurnCancelled(bytes32 indexed requestId)',
    'event BurnAborted(bytes32 indexed requestId)',
    'event BurnProposalDeclined(bytes32 indexed requestId, bytes32 userSecret)',
    'event BurnSlashed(bytes32 indexed requestId, address indexed user, uint256 collateralSeized, bytes32 userSecret)',
  'event BurnRefunded(bytes32 indexed requestId, bytes32 userSecret)',
    'function proposeHash(bytes32 requestId, bytes32 secretHash, bytes32 lpPublicSpendKey, bytes32 lpPublicViewKey) external',
    'function finalizeBurn(bytes32 requestId, bytes32 secret) external',
    'function revealBurnSecret(bytes32 requestId, bytes32 secret) external',
    'function settleBurn(bytes32 requestId) external',
    'function claimSlashedCollateral(bytes32 requestId, bytes32 userSecret) external',
  'function refundCommittedBurn(bytes32 requestId, bytes32 userSecret) external',
    'function resolveDeclinedProposal(bytes32 requestId, bytes32 userSecret) external',
    'function getBurnRequest(bytes32 requestId) external view returns (tuple(bytes32 requestId, address user, address lpVault, uint256 wsxmrAmount, uint256 xmrAmount, uint256 lockedCollateral, uint256 rewardCollateral, bytes32 secretHash, uint256 deadline, uint256 vaultLiquidationNonce, uint256 normalizedDebtAmount, uint8 status, address issuerVault, bytes32 userClaimCommitment, bytes32 userPublicKey, bytes32 userViewKey, uint256 thresholdAtRequest, bytes32 revealedSecret))',
  ];

  const existingAbi = hub.interface.fragments.map(f => f.format('full'));
  const mergedAbi = Array.from(new Set([...existingAbi, ...burnAbi]));
  hubContract = new ethers.Contract(ctx.hubAddress || hub.target, mergedAbi, wallet);

  // Use polling instead of hub.on() to avoid filter issues with Base Sepolia RPC
  let lastCheckedBlock = 0;
  let lastPollError = '';
  provider.getBlockNumber()
    .then(b => { lastCheckedBlock = b; })
    .catch(err => console.warn(`[${CHAIN}][Burn] Initial block number fetch failed:`, err.message));

  setInterval(async () => {
    try {
      const currentBlock = await provider.getBlockNumber();
      if (currentBlock <= lastCheckedBlock) return;
      const fromBlock = lastCheckedBlock + 1;
      if (fromBlock > currentBlock) return;

      // Helper to query with retry on rate limit
      async function safeQuery(filter, from, to) {
        let retries = 3;
        while (retries > 0) {
          try {
            return await queryFilterChunked(hubContract, filter, from, to);
          } catch (err) {
            if (err.message?.includes('rate limit') || err.code === 'UNKNOWN_ERROR') {
              retries--;
              if (retries === 0) throw err;
              await new Promise(r => setTimeout(r, 5000));
            } else {
              throw err;
            }
          }
        }
        return [];
      }

      // Poll for BurnRequested
      const requested = await safeQuery(hubContract.filters.BurnRequested(), fromBlock, currentBlock);
      for (const event of requested) {
        const { requestId, user, lpVault, wsxmrAmount, xmrAmount, rewardCollateral, claimCommitment, userPublicKey, userViewKey } = event.args;
        handleBurnRequest(requestId, user, lpVault, wsxmrAmount, xmrAmount, claimCommitment, userPublicKey, userViewKey);
      }

      // Poll for BurnCommitted
      const committed = await safeQuery(hubContract.filters.BurnCommitted(), fromBlock, currentBlock);
      for (const event of committed) {
        handleBurnCommitted(event.args.requestId);
      }

      // Poll for BurnFinalized
      const finalized = await safeQuery(hubContract.filters.BurnFinalized(), fromBlock, currentBlock);
      for (const event of finalized) {
        handleBurnFinalized(event.args.requestId, event.args.secret, event.args.rewardPaid);
      }

      // Poll for BurnCancelled / BurnAborted
      const cancelled = await safeQuery(hubContract.filters.BurnCancelled(), fromBlock, currentBlock);
      for (const event of cancelled) {
        handleBurnCancelled(event.args.requestId);
      }
      const aborted = await safeQuery(hubContract.filters.BurnAborted(), fromBlock, currentBlock);
      for (const event of aborted) {
        handleBurnCancelled(event.args.requestId);
      }

      // Poll for BurnProposalDeclined (user resolved — LP should sweep shared XMR)
      const declined = await safeQuery(hubContract.filters.BurnProposalDeclined(), fromBlock, currentBlock);
      for (const event of declined) {
        handleBurnProposalDeclined(event.args.requestId, event.args.userSecret);
      }

      // Poll for BurnSlashed (collateral compensation path — LP should sweep shared XMR)
      const slashed = await safeQuery(hubContract.filters.BurnSlashed(), fromBlock, currentBlock);
      for (const event of slashed) {
        handleBurnSlashed(event.args.requestId, event.args.userSecret);
      }

      // Poll for BurnRefunded (atomic reversal path — same shared-XMR recovery)
      const refunded = await safeQuery(hubContract.filters.BurnRefunded(), fromBlock, currentBlock);
      for (const event of refunded) {
        handleBurnRefunded(event.args.requestId, event.args.userSecret);
      }

      lastCheckedBlock = currentBlock;
      lastPollError = '';
    } catch (err) {
      const msg = err.message || String(err);
      if (msg !== lastPollError) {
        console.error(`[${CHAIN}][Burn] Poll error:`, msg);
        lastPollError = msg;
      }
    }
  }, 15000);

  console.log(`[${CHAIN}][Burn] Event listeners attached for burn operations`);
}

/**
 * Handle BurnRefunded event. This is the atomic-reversal analogue of a slash:
 * the user revealed their key half to recover escrowed wsXMR, so the LP uses
 * the same shared-key sweep path to recover any XMR it locked.
 */
async function handleBurnRefunded(requestId, userSecret) {
  console.log(`[${CHAIN}][Burn] BurnRefunded ${ethers.hexlify(requestId)} — sweeping shared XMR like a slash reversal`);
  await handleBurnSlashed(requestId, userSecret);
}

// ─── Startup Recovery ─────────────────────────────────────────────────────

/**
 * Recover burn state after server restart.
 * Loads persisted burn secrets, queries on-chain status, and rehydrates
 * the pendingBurns Map. Resumes processing for active burns.
 * Must be called after attachEventListeners so hubContract is set.
 */
async function startupRecoverBurns() {
  if (!hubContract) {
    console.warn(`[${CHAIN}][Burn Recovery] hubContract not set — skipping`);
    return;
  }

  const secrets = loadBurnSecrets();
  const reqIds = Object.keys(secrets);
  if (reqIds.length === 0) {
    console.log(`[${CHAIN}][Burn Recovery] No persisted burn secrets found`);
  } else {
    console.log(`[${CHAIN}][Burn Recovery] Found ${reqIds.length} persisted burn(s), checking on-chain status...`);
  }

  for (const reqIdHex of reqIds) {
    const saved = secrets[reqIdHex];
    try {
      const burnReq = await hubContract.getBurnRequest(reqIdHex);
      const status = Number(burnReq.status);

      // BurnStatus: 0=INVALID, 1=REQUESTED, 2=PROPOSED, 3=COMMITTED, 4=COMPLETED, 5=SLASHED, 6=CANCELLED
      if (status === 4 || status === 5 || status === 6) {
        console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} is terminal (status=${status}), skipping`);
        continue;
      }

      // Rehydrate BurnState in pendingBurns
      const burn = new BurnState(
        reqIdHex, saved.user, saved.lpVault,
        saved.wsxmrAmount, saved.xmrAmount,
        burnReq.userClaimCommitment || saved.claimCommitment || ethers.ZeroHash,
        burnReq.userPublicKey || saved.userPublicKey || ethers.ZeroHash,
        burnReq.userViewKey || saved.userViewKey || ethers.ZeroHash
      );
      burn.secret = saved.secret;
      burn.secretHash = saved.secretHash;
      burn.lpPublicSpendKey = saved.lpPublicSpendKey;
      burn.lpPublicViewKey = saved.lpPublicViewKey;
      burn.sharedAddress = saved.sharedAddress;
      burn.moneroTxHash = saved.moneroTxHash;
      burn.proposeTxHash = saved.proposeTxHash;
      burn.finalizeTxHash = saved.finalizeTxHash;
      burn.moneroTxKey = saved.moneroTxKey || null;
      burn.moneroTxMetadata = saved.moneroTxMetadata || null;
      burn.moneroTxFee = saved.moneroTxFee || null;
      burn.payoutState = saved.payoutState || null;
      burn.payoutScanHeight = saved.payoutScanHeight || 0;
      burn.payoutError = saved.payoutError || null;
      burn.createdAt = saved.createdAt || Date.now();

      if (status === 1) {
        // REQUESTED — LP never proposed (may have crashed before proposeHash)
        burn.state = 'requested';
        pendingBurns.set(reqIdHex, burn);
        console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} is REQUESTED — re-running processPropose`);
        if (AUTO_PROCESS_BURNS) {
          (async () => {
            try { await processPropose(reqIdHex); }
            catch (err) { console.error(`[${CHAIN}][Burn Recovery] processPropose failed for ${reqIdHex}:`, err.message); }
          })();
        }
      } else if (status === 2) {
        // PROPOSED — waiting for user to confirmMoneroLock
        burn.state = 'proposed';
        pendingBurns.set(reqIdHex, burn);
        console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} is PROPOSED — waiting for BurnCommitted event`);
        // Recompute sharedAddress if missing (e.g. secret was saved manually)
        if (!burn.sharedAddress && burn.userPublicKey && burn.userViewKey && burn.lpPublicSpendKey) {
          try {
            burn.sharedAddress = await moneroCrypto.computeBurnAddress(
              ethers.hexlify(burn.userPublicKey),
              ethers.hexlify(burn.userViewKey),
              burn.lpPublicSpendKey
            );
            console.log(`[${CHAIN}][Burn Recovery] Recomputed shared address for ${reqIdHex}: ${burn.sharedAddress}`);
          } catch (err) {
            console.warn(`[${CHAIN}][Burn Recovery] Could not recompute shared address:`, err.message);
          }
        }
        // Retry XMR send if it was never sent (e.g. wallet was empty at first attempt)
        if (burn.payoutState !== 'relayed' && burn.sharedAddress && moneroWallet.isWalletConfigured()) {
          console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} payout is not relayed — refreshing wallet and recovering payout state...`);
          (async () => {
            try {
              await moneroWallet.refreshWallet();
              const xmrAmountAtomic = BigInt(burn.xmrAmount);
              const result = await ensureBurnPayout(reqIdHex, burn, burn.sharedAddress, xmrAmountAtomic);
              updateBurnSecretState(reqIdHex, 'proposed', { moneroTxHash: result.txHash, error: null });
              console.log(`[${CHAIN}][Burn Recovery] XMR payout relayed for ${reqIdHex}: txHash=${result.txHash}`);
            } catch (retryErr) {
              console.error(`[${CHAIN}][Burn Recovery] XMR payout recovery failed for ${reqIdHex}:`, retryErr.message);
              updateBurnSecretState(reqIdHex, 'proposed', { error: retryErr.message });
              scheduleXmrSendRetry(reqIdHex, burn, burn.sharedAddress);
            }
          })();
        }
      } else if (status === 3) {
        // COMMITTED — user confirmed, LP needs to finalize
        burn.state = 'committed';
        burn.finalizeRetries = (saved.finalizeRetries || 0);
        pendingBurns.set(reqIdHex, burn);
        if (burn.finalizeRetries >= 3) {
          console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} is COMMITTED but already failed ${burn.finalizeRetries}x — giving up`);
          continue;
        }
        console.log(`[${CHAIN}][Burn Recovery] ${reqIdHex} is COMMITTED — finalizing now (attempt ${burn.finalizeRetries + 1}/3)`);
        if (AUTO_PROCESS_BURNS) {
          (async () => {
            try {
              await processFinalize(reqIdHex);
            } catch (err) {
              burn.finalizeRetries = (burn.finalizeRetries || 0) + 1;
              updateBurnSecretState(reqIdHex, 'committed', { finalizeRetries: burn.finalizeRetries });
              console.error(`[${CHAIN}][Burn Recovery] processFinalize failed for ${reqIdHex} (${burn.finalizeRetries}/3):`, err.message);
            }
          })();
        }
      }
    } catch (err) {
      console.warn(`[${CHAIN}][Burn Recovery] Could not check burn ${reqIdHex}:`, err.message);
    }
  }

  // Also scan recent BurnRequested events for our vault that aren't in persisted secrets
  try {
    const currentBlock = await provider.getBlockNumber();
    // Scan far enough back to catch burns orphaned by a restart — an LP
    // crash between BurnRequested and proposeHash leaves no persisted
    // secret, so a narrow window would strand the user until deadline.
    const deployedAt = ctx.deployment?.deployedAtBlock || 0;
    const fromBlock = Math.max(deployedAt, currentBlock - 20000);
    const burnEvents = await queryFilterChunked(hubContract, hubContract.filters.BurnRequested(), fromBlock, currentBlock);
    const ourBurns = burnEvents.filter(
      e => e.args.lpVault.toLowerCase() === wallet.address.toLowerCase()
    );

    for (const event of ourBurns) {
      const reqIdHex = ethers.hexlify(event.args.requestId);
      if (pendingBurns.has(reqIdHex) || secrets[reqIdHex]) continue;

      try {
        const burnReq = await hubContract.getBurnRequest(reqIdHex);
        const status = Number(burnReq.status);
        if (status === 4 || status === 5 || status === 6) continue;

        console.log(`[${CHAIN}][Burn Recovery] Found untracked active burn ${reqIdHex} (status=${status}) — rehydrating`);
        const burn = new BurnState(
          reqIdHex, event.args.user, event.args.lpVault,
          event.args.wsxmrAmount, event.args.xmrAmount,
          event.args.claimCommitment, event.args.userPublicKey, event.args.userViewKey
        );

        if (status === 1) {
          burn.state = 'requested';
          pendingBurns.set(reqIdHex, burn);
          if (AUTO_PROCESS_BURNS) {
            (async () => {
              try { await processPropose(reqIdHex); }
              catch (err) { console.error(`[${CHAIN}][Burn Recovery] processPropose failed for ${reqIdHex}:`, err.message); }
            })();
          }
        } else if (status === 2) {
          burn.state = 'proposed';
          pendingBurns.set(reqIdHex, burn);
        } else if (status === 3) {
          // COMMITTED but no persisted secret — can't finalize without LP secret
          burn.state = 'committed';
          burn.error = 'LP secret lost — cannot finalize';
          pendingBurns.set(reqIdHex, burn);
          console.error(`[${CHAIN}][Burn Recovery] ${reqIdHex} is COMMITTED but LP secret not persisted — CANNOT FINALIZE`);
        }
      } catch (err) {
        console.warn(`[${CHAIN}][Burn Recovery] Could not check untracked burn ${reqIdHex}:`, err.message);
      }
    }
  } catch (err) {
    console.warn(`[${CHAIN}][Burn Recovery] Could not scan recent BurnRequested events:`, err.message);
  }

  console.log(`[${CHAIN}][Burn Recovery] Recovery complete`);
}

/**
 * Reconcile persisted burns against outgoing Monero payments. Duplicate payouts
 * are critical in every state; missing payouts are critical once the LP may
 * reveal/revealed the secret (committed, revealed, finalized).
 */
async function reconcileBurnPayouts() {
  if (!moneroWallet.isWalletConfigured()) return { checked: 0, duplicates: 0, missing: 0 };
  const secrets = loadBurnSecrets();
  let checked = 0;
  let duplicates = 0;
  let missing = 0;
  for (const [reqIdHex, saved] of Object.entries(secrets)) {
    if (!saved.sharedAddress || !saved.xmrAmount) continue;
    const activeRisk = ['committed', 'revealed', 'finalized'].includes(saved.state);
    const payoutAttempted = saved.moneroTxHash || ['building', 'built', 'relayed', 'built-invalid'].includes(saved.payoutState);
    if (!activeRisk && !payoutAttempted) continue;
    checked++;
    const scanHeight = Math.max(0, Number(saved.payoutScanHeight || 0) - 5);
    const matches = await moneroWallet.findOutgoingTransfersTo(
      saved.sharedAddress,
      BigInt(saved.xmrAmount),
      scanHeight,
    ).catch((err) => {
      console.warn(`[${CHAIN}][Burn Reconcile] scan failed for ${reqIdHex}: ${err.message}`);
      return [];
    });
    const txids = [...new Set(matches.map((t) => t.txid).filter(Boolean))];
    if (txids.length > 1) {
      duplicates++;
      console.error(`[${CHAIN}][Burn Reconcile] CRITICAL: duplicate XMR payouts for ${reqIdHex}: ${txids.join(',')}`);
      updateBurnSecretState(reqIdHex, saved.state, { payoutReconciliation: 'duplicate', payoutReconciliationTxids: txids });
    } else if (txids.length === 0 && activeRisk) {
      missing++;
      console.error(`[${CHAIN}][Burn Reconcile] CRITICAL: no outgoing XMR payout found for ${saved.state} burn ${reqIdHex}`);
      updateBurnSecretState(reqIdHex, saved.state, { payoutReconciliation: 'missing' });
    } else {
      updateBurnSecretState(reqIdHex, saved.state, { payoutReconciliation: 'ok', payoutReconciliationTxids: txids });
    }
  }
  if (checked > 0) {
    console.log(`[${CHAIN}][Burn Reconcile] checked=${checked} duplicates=${duplicates} missing=${missing}`);
  }
  return { checked, duplicates, missing };
}


return { attachEventListeners, startupRecoverBurns, reconcileBurnPayouts, pendingBurns, handleBurnRequest };
}
