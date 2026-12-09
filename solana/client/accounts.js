// accounts.js — on-chain account scanning. Solana has no event logs to
// subscribe to; request discovery = getProgramAccounts + memcmp filters +
// Anchor decoding. This is what the LP server polls.

import { sha256 } from '@noble/hashes/sha2.js';
import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';

/** Anchor account discriminator = sha256("account:<Name>")[0..8]. */
export function accountDisc(name) {
  return Buffer.from(sha256(new TextEncoder().encode(`account:${name}`))).subarray(0, 8);
}

export const DISCRIMINATORS = {
  mintRequest: accountDisc('MintRequest'),
  burnRequest: accountDisc('BurnRequest'),
  vault: accountDisc('Vault'),
  globalState: accountDisc('GlobalState'),
  pendingReturns: accountDisc('PendingReturns'),
  coLpRequest: accountDisc('CoLPRequest'),
  coLpPosition: accountDisc('CoLPPosition'),
};

// Byte offsets into the account data (after the 8-byte discriminator) for
// fields we filter on with memcmp. Keep in sync with state/*.rs field order.
export const OFFSETS = {
  // MintRequest: request_id[32], initiator[32], recipient[32], lp_vault[32]
  mintLpVault: 8 + 32 * 3,
  // BurnRequest: request_id[32], user[32], lp_vault[32]
  burnLpVault: 8 + 32 * 2,
  // CoLPRequest: request_id[32], vault[32]
  coLpVault: 8 + 32,
};

/** Filter for all MintRequest accounts belonging to a vault. */
export function mintRequestsForVault(vault) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.mintRequest) } },
    {
      memcmp: {
        offset: OFFSETS.mintLpVault,
        bytes: vault.toBase58(),
      },
    },
  ];
}

/** Filter for all BurnRequest accounts belonging to a vault. */
export function burnRequestsForVault(vault) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.burnRequest) } },
    {
      memcmp: {
        offset: OFFSETS.burnLpVault,
        bytes: vault.toBase58(),
      },
    },
  ];
}

/** Filter for all CoLPRequest accounts belonging to a vault. */
export function coLpRequestsForVault(vault) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.coLpRequest) } },
    {
      memcmp: {
        offset: OFFSETS.coLpVault,
        bytes: vault.toBase58(),
      },
    },
  ];
}

/** Fetch + decode all MintRequests for a vault, optionally filtered by status. */
export async function scanMintRequests(conn, program, vault, statuses) {
  const reqs = await scanRequests(conn, program, vault, 'mint');
  return reqs.filter(r => !statuses || statuses.has(statusName(r.request.status)));
}

/** Fetch + decode all BurnRequests for a vault, optionally filtered by status. */
export async function scanBurnRequests(conn, program, vault, statuses) {
  const reqs = await scanRequests(conn, program, vault, 'burn');
  return reqs.filter(r => !statuses || statuses.has(statusName(r.request.status)));
}

/** Fetch + decode CoLpRequests for a vault, with slow GPA reconciliation. */
export async function scanCoLpRequests(conn, program, vault, statuses) {
  const key = `${vault.toBase58()}|colp`;
  const now = Date.now();
  const dueGpa = now - (gpaScanState.get(key) || 0) >= GPA_RESCAN_MS;
  const all = await scanRequestsViaSignaturesCached(conn, program, vault);
  const base = all.colps;
  const filterStatuses = (rows) =>
    rows.filter(r => !statuses || statuses.has(statusName(r.request.status)));
  if (!dueGpa) return filterStatuses(base);
  gpaScanState.set(key, now);

  if (gpaUnsupported.has(conn.rpcEndpoint)) return filterStatuses(base);
  let gpa = null;
  try {
    const raw = await Promise.race([
      conn.getProgramAccounts(program.programId, {
        filters: coLpRequestsForVault(vault),
      }),
      new Promise((res) => setTimeout(() => res(null), 10000)),
    ]);
    if (raw) {
      gpa = raw.map(({ pubkey, account }) => ({
        pubkey,
        request: program.coder.accounts.decode('coLpRequest', account.data),
      }));
    }
  } catch (e) {
    if (/getProgramAccounts is not available|method not found|invalid request|400 Bad Request/i.test(e.message || '')) {
      gpaUnsupported.add(conn.rpcEndpoint);
    }
  }
  if (!gpa) return filterStatuses(base);
  const seen = new Map();
  for (const r of [...base, ...gpa]) seen.set(r.pubkey.toBase58(), r);
  return filterStatuses([...seen.values()]);
}

// Signature scanning is the per-tick fast path: after the first scan it only
// fetches new vault transactions and re-reads known candidates. GPA is a slow
// reconciliation path because public-devnet GPA is expensive/throttled and some
// providers block it. The previous implementation always ran both paths,
// multiplying public-RPC pressure and causing the 429 log cascade.
const GPA_RESCAN_MS = Number(process.env.GPA_RESCAN_MS || 5 * 60 * 1000);
const gpaScanState = new Map(); // vault|kind → last attempt ms
const gpaUnsupported = new Set(); // RPC endpoint URLs observed to reject GPA

async function scanRequests(conn, program, vault, kind) {
  const key = `${vault.toBase58()}|${kind}`;
  const now = Date.now();
  const dueGpa = now - (gpaScanState.get(key) || 0) >= GPA_RESCAN_MS;
  const sig = await scanRequestsViaSignaturesCached(conn, program, vault);
  const base = kind === 'mint' ? sig.mints : sig.burns;
  if (!dueGpa) return base;
  gpaScanState.set(key, now);

  if (gpaUnsupported.has(conn.rpcEndpoint)) return base;
  let gpa = null;
  try {
    const raw = await Promise.race([
      conn.getProgramAccounts(program.programId, {
        filters: kind === 'mint' ? mintRequestsForVault(vault) : burnRequestsForVault(vault),
      }),
      new Promise((res) => setTimeout(() => res(null), 10000)),
    ]);
    if (raw) {
      gpa = raw.map(({ pubkey, account }) => ({
        pubkey,
        request: program.coder.accounts.decode(kind === 'mint' ? 'mintRequest' : 'burnRequest', account.data),
      }));
    }
  } catch (e) {
    if (/getProgramAccounts is not available|method not found|invalid request|400 Bad Request/i.test(e.message || '')) {
      gpaUnsupported.add(conn.rpcEndpoint);
    }
  }
  if (!gpa) return base;
  const seen = new Map();
  for (const r of [...base, ...gpa]) seen.set(r.pubkey.toBase58(), r);
  return [...seen.values()];
}

function timeoutAfter(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise(res => setTimeout(() => res(fallback), ms)),
  ]).catch(() => fallback);
}

// ── Signature-based discovery (GPA-free fallback) ────────────────────────────
// getSignaturesForAddress + getMultipleAccountsInfo are available on free-tier
// RPCs that reject getProgramAccounts. We collect account keys from every tx
// that touched the vault, then filter to MintRequest/BurnRequest accounts by
// discriminator + lp_vault field.

const sigScanCache = new Map(); // vaultB58 → { sigs: Set, candidates: Set<pubkeyB58> }

function sigScanState(vault) {
  const key = vault.toBase58();
  if (!sigScanCache.has(key)) sigScanCache.set(key, { sigs: new Set(), candidates: new Set() });
  return sigScanCache.get(key);
}

// Mint and burn pipelines scan back-to-back. Share one signature scan result
// for a few seconds so those two ticks do not duplicate the same candidate
// getMultipleAccountsInfo work.
const sigScanResultCache = new Map(); // vaultB58 → { at, promise }
const SIG_SCAN_CACHE_MS = Number(process.env.SIG_SCAN_CACHE_MS || 8000);

function scanRequestsViaSignaturesCached(conn, program, vault) {
  const key = vault.toBase58();
  const cur = sigScanResultCache.get(key);
  if (cur && Date.now() - cur.at < SIG_SCAN_CACHE_MS) return cur.promise;
  const promise = scanRequestsViaSignatures(conn, program, vault);
  sigScanResultCache.set(key, { at: Date.now(), promise });
  promise.catch(() => {}).finally(() => {
    const entry = sigScanResultCache.get(key);
    if (entry?.promise === promise && Date.now() - entry.at >= SIG_SCAN_CACHE_MS) {
      sigScanResultCache.delete(key);
    }
  });
  return promise;
}

export async function scanRequestsViaSignatures(conn, program, vault, sigLimit = 100) {
  const st = sigScanState(vault);
  const sigs = await conn.getSignaturesForAddress(vault, { limit: sigLimit });
  const fresh = sigs.filter(s => !st.sigs.has(s.signature));

  for (const s of fresh) {
    try {
      const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 });
      if (!tx) continue;
      const msg = tx.transaction.message;
      const keys = msg.staticAccountKeys ?? msg.accountKeys ?? [];
      for (const k of keys) st.candidates.add((k.pubkey ?? k).toBase58());
      const la = tx.meta?.loadedAddresses;
      if (la) for (const k of [...la.writable, ...la.readonly]) st.candidates.add(k.toBase58());
      // Mark seen only after the transaction was fetched and mined for account
      // keys. Under RPC throttling a failed fetch must be retried on the next
      // scan; marking it seen here permanently drops the request account.
      st.sigs.add(s.signature);
    } catch (_) { /* tx fetch failed — retry this signature on the next scan */ }
  }

  // Re-fetch every candidate each scan so status transitions are observed.
  const pks = [...st.candidates].map(b => new PublicKey(b));
  const mints = [], burns = [], colps = [];
  for (let i = 0; i < pks.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(pks.slice(i, i + 100));
    infos.forEach((info, j) => {
      if (!info || !info.owner.equals(program.programId)) return;
      const data = info.data;
      const disc = Buffer.from(data.subarray(0, 8));
      if (disc.equals(DISCRIMINATORS.mintRequest)) {
        const req = program.coder.accounts.decode('mintRequest', data);
        if (req.lpVault.equals(vault)) mints.push({ pubkey: pks[i + j], request: req });
      } else if (disc.equals(DISCRIMINATORS.burnRequest)) {
        const req = program.coder.accounts.decode('burnRequest', data);
        if (req.lpVault.equals(vault)) burns.push({ pubkey: pks[i + j], request: req });
      } else if (disc.equals(DISCRIMINATORS.coLpRequest)) {
        const req = program.coder.accounts.decode('coLpRequest', data);
        if (req.vault.equals(vault)) colps.push({ pubkey: pks[i + j], request: req });
      }
    });
  }
  return { mints, burns, colps };
}


// Co-LP discovery for the browser. Scanning the market's transaction history is
// far too expensive for public RPCs (one getTransaction per historical signature).
// Both co-LP account types index the user and vault in fixed fields, so use
// filtered getProgramAccounts instead: normally 2-4 RPC calls total.
export function coLpPositionsForUser(user) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.coLpPosition) } },
    // CoLPPosition: vault[32], user[32]
    { memcmp: { offset: 8 + 32, bytes: user.toBase58() } },
  ];
}

export function coLpRequestsForUser(user) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.coLpRequest) } },
    // CoLPRequest: request_id[32], vault[32], user[32]
    { memcmp: { offset: 8 + 32 + 32, bytes: user.toBase58() } },
  ];
}

export function coLpPositionsForVault(vault) {
  return [
    { memcmp: { offset: 0, bytes: bs58.encode(DISCRIMINATORS.coLpPosition) } },
    { memcmp: { offset: 8, bytes: vault.toBase58() } },
  ];
}

const userColpScanCache = new Map();

async function fetchCoLpGpa(conn, program, filters, kind) {
  const raw = await conn.getProgramAccounts(program.programId, { filters });
  return raw.map(({ pubkey, account }) => ({
    publicKey: pubkey,
    account: program.coder.accounts.decode(kind, account.data),
  }));
}

export async function scanUserCoLpAccounts(
  conn,
  program,
  user,
  lpVaults = [],
  { cacheMs = 12000, force = false } = {}
) {
  const vaultKeys = [...new Set(lpVaults.map((v) => v.toBase58()))].sort();
  const key = `${conn.rpcEndpoint}|${user.toBase58()}|${vaultKeys.join(',')}`;
  const now = Date.now();
  const cached = userColpScanCache.get(key);
  if (!force && cached && now - cached.at < cacheMs) return cached.rows;

  const jobs = [
    ['userPositions', coLpPositionsForUser(user), 'coLpPosition'],
    ['userRequests', coLpRequestsForUser(user), 'coLpRequest'],
  ];
  for (const vault of lpVaults) {
    jobs.push(['vaultPositions', coLpPositionsForVault(vault), 'coLpPosition']);
    jobs.push(['vaultRequests', coLpRequestsForVault(vault), 'coLpRequest']);
  }

  const rows = { colpPositions: [], colpRequests: [] };
  const seen = new Set();
  try {
    // GPA is expensive on validators; keep these few filtered calls sequential
    // rather than bursting them all into the same rate-limit window.
    for (const [, filters, kind] of jobs) {
      for (const row of await fetchCoLpGpa(conn, program, filters, kind)) {
        const dedupe = kind + row.publicKey.toBase58();
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        if (kind === 'coLpPosition') rows.colpPositions.push(row);
        else rows.colpRequests.push(row);
      }
    }
  } catch (e) {
    const unsupported = /getProgramAccounts is not available|method not found|invalid request/i.test(e.message || '');
    if (!unsupported) throw e;
    // Provider-disabled GPA fallback. Keep this deliberately shallow; it is a
    // recovery path only, not the normal browser scan.
    const scanned = await scanAccountsViaSignatures(conn, program, user, { sigLimit: 15, txConcurrency: 1 });
    rows.colpPositions = scanned.colpPositions.filter(({ account }) => account.user.equals(user));
    rows.colpRequests = scanned.colpRequests.filter(({ account }) => account.user.equals(user));
  }
  userColpScanCache.set(key, { at: now, rows });
  return rows;
}

// Generic signature-indexed account scan. This is the browser recovery path
// for RPCs where getProgramAccounts is unavailable. Anchor it at an address
// that is guaranteed to appear in the target transactions: the user's wallet
// for their requests, globalState for vault creation, or marketPool for co-LP.
export async function scanAccountsViaSignatures(
  conn,
  program,
  anchorAddress,
  { sigLimit = 50, txConcurrency = 4 } = {}
) {
  const sigs = await conn.getSignaturesForAddress(anchorAddress, { limit: sigLimit });
  const candidates = new Set();
  const candidateTx = new Map();
  const rows = { mints: [], burns: [], vaults: [], colpRequests: [], colpPositions: [] };

  for (let i = 0; i < sigs.length; i += txConcurrency) {
    const batch = sigs.slice(i, i + txConcurrency);
    const txs = await Promise.all(batch.map(async (s) => ({
      sig: s,
      tx: await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null),
    })));
    for (const { sig, tx } of txs) {
      if (!tx) continue;
      const note = (k) => {
        const b58 = (k.pubkey ?? k).toBase58();
        candidates.add(b58);
        // Signatures are newest-first. Overwriting while walking backwards leaves
        // the oldest scanned touch — normally the creating transaction.
        candidateTx.set(b58, { signature: sig.signature, blockTime: sig.blockTime || tx.blockTime || 0 });
      };
      const msg = tx.transaction.message;
      const keys = msg.staticAccountKeys ?? msg.accountKeys ?? [];
      for (const k of keys) note(k);
      const la = tx.meta?.loadedAddresses;
      if (la) for (const k of [...la.writable, ...la.readonly]) note(k);
    }
  }

  const pks = [...candidates].map((b) => {
    try { return new PublicKey(b); } catch { return null; }
  }).filter(Boolean);
  const seen = new Set();
  const push = (kind, pubkey, account) => {
    const key = kind + pubkey.toBase58();
    if (seen.has(key)) return;
    seen.add(key);
    const meta = candidateTx.get(pubkey.toBase58()) || {};
    rows[kind].push({ publicKey: pubkey, account, signature: meta.signature, blockTime: meta.blockTime || 0 });
  };

  for (let i = 0; i < pks.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(pks.slice(i, i + 100));
    infos.forEach((info, j) => {
      if (!info || !info.owner.equals(program.programId)) return;
      const data = info.data;
      const disc = Buffer.from(data.subarray(0, 8));
      const pubkey = pks[i + j];
      try {
        if (disc.equals(DISCRIMINATORS.mintRequest)) push('mints', pubkey, program.coder.accounts.decode('mintRequest', data));
        else if (disc.equals(DISCRIMINATORS.burnRequest)) push('burns', pubkey, program.coder.accounts.decode('burnRequest', data));
        else if (disc.equals(DISCRIMINATORS.vault)) push('vaults', pubkey, program.coder.accounts.decode('vault', data));
        else if (disc.equals(DISCRIMINATORS.coLpRequest)) push('colpRequests', pubkey, program.coder.accounts.decode('coLpRequest', data));
        else if (disc.equals(DISCRIMINATORS.coLpPosition)) push('colpPositions', pubkey, program.coder.accounts.decode('coLpPosition', data));
      } catch (_) { /* unrelated/corrupt candidate */ }
    });
  }
  return rows;
}

export async function scanUserRequestsViaSignatures(conn, program, user, opts) {
  const rows = await scanAccountsViaSignatures(conn, program, user, opts);
  return {
    mints: rows.mints.filter(({ account }) => account.initiator.equals(user)),
    burns: rows.burns.filter(({ account }) => account.user.equals(user)),
  };
}

/** Anchor enum → { pending: {} } → 'pending'. */
export function statusName(statusEnum) {
  if (!statusEnum) return null;
  const k = Object.keys(statusEnum);
  return k.length ? k[0] : null;
}
