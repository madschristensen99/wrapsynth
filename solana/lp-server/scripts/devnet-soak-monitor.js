// devnet-soak-monitor.js — week-long devnet observability loop.
// Writes one JSON object per tick to SOAK_LOG (jsonl) and prints a compact
// operational summary. Read-only: it never sends transactions.

import fs from 'fs';
import path from 'path';
import { Connection } from '@solana/web3.js';
import { WrapSynthClient, accounts } from '../../client/client.js';

const Q64 = 1n << 64n;
const LOOP_SECONDS = Number(process.env.SOAK_INTERVAL_SECONDS || 900);
const ONCE = process.argv.includes('--once');
const LOG_PATH = process.env.SOAK_LOG || '/root/solana-lp-live/devnet-soak.jsonl';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bi = (x) => BigInt(x?.toString?.() ?? x ?? 0);
const statusName = (s) => accounts.statusName(s) || 'unknown';

const keypairFile = process.env.LP_KEYPAIR || `${process.env.HOME}/.config/solana/id.json`;
const c = WrapSynthClient.fromDevnet(keypairFile, process.env.DEVNET_CONFIG);

// Alchemy free tier rejects getProgramAccounts. Scan through public devnet while
// normal single-account reads continue using the configured primary RPC.
const gpaConn = new Connection(process.env.GPA_URL || 'https://api.devnet.solana.com', 'confirmed');
const gpa = gpaConn.getProgramAccounts.bind(gpaConn);
c.conn.getProgramAccounts = async (...args) => {
  let last;
  for (let i = 0; i < Number(process.env.GPA_RETRIES || 4); i++) {
    try { return await gpa(...args); } catch (e) { last = e; await sleep(Number(process.env.GPA_RETRY_DELAY_MS || 4000)); }
  }
  throw last;
};

function sampleWindow(pool, windowSec) {
  const width = Number(pool.bucketWidth.toString());
  const now = Number(pool.lastUpdate.toString());
  if (!windowSec || width <= 0) return [0n, 0n];
  if (now < Number(pool.createdAt.toString()) + windowSec) return [0n, 0n];
  const target = now - windowSec;
  let priceIntegral = 0n;
  let inverseIntegral = 0n;
  for (const bucket of pool.buckets) {
    const index = Number(bucket.index.toString());
    if (index <= 0) continue;
    const start = index * width;
    const end = start + width;
    const overlapStart = Math.max(start, target);
    const overlapEnd = Math.min(end, now);
    if (overlapEnd <= overlapStart) continue;
    const overlap = BigInt(overlapEnd - overlapStart);
    const widthB = BigInt(width);
    priceIntegral += (bi(bucket.priceIntegral) * overlap) / widthB;
    inverseIntegral += (bi(bucket.inverseLiquidityIntegralQ64) * overlap) / widthB;
  }
  if (priceIntegral === 0n || inverseIntegral === 0n) return [0n, 0n];
  return [priceIntegral / BigInt(windowSec), (BigInt(windowSec) * Q64) / inverseIntegral];
}

function riskSnapshot(pool) {
  const spot = bi(pool.wsxmrReserve) === 0n
    ? 0n
    : (bi(pool.collateralReserve) * 100_000_000n) / bi(pool.wsxmrReserve);
  const windows = pool.twapWindows.map((w) => Number(w.toString()));
  const samples = windows.map((w) => sampleWindow(pool, w));
  const prices = samples.map(([p]) => p);
  const liqs = samples.map(([, l]) => l);
  let active = prices.every((p) => p > 0n) && liqs.every((l) => l > 0n);
  let harmonic = 0n;
  if (active) {
    harmonic = liqs.reduce((a, b) => (a < b ? a : b));
    const totalShares = bi(pool.totalShares);
    if (harmonic > totalShares) harmonic = totalShares;
    const requiredExternal = (totalShares * 500n) / 10_000n;
    const minPrice = prices.reduce((a, b) => (a < b ? a : b));
    const wsxmrValue = (bi(pool.wsxmrReserve) * minPrice) / 100_000_000n;
    const depth = bi(pool.collateralReserve) + wsxmrValue;
    active = harmonic >= bi(pool.minLiquidity)
      && harmonic >= 1_000n
      && bi(pool.externalColpCredit) >= requiredExternal
      && (bi(pool.minDepthValue) === 0n || depth >= bi(pool.minDepthValue));
  }
  const deviationBps = active && prices[0] > 0n
    ? Number(((spot > prices[0] ? spot - prices[0] : prices[0] - spot) * 10_000n) / prices[0])
    : null;
  return {
    active,
    spot: spot.toString(),
    shortTwap: prices[0]?.toString(),
    mediumTwap: prices[1]?.toString(),
    longTwap: prices[2]?.toString(),
    harmonicLiquidity: harmonic.toString(),
    spotShortDeviationBps: deviationBps,
    externalCreditBpsOfShares: bi(pool.totalShares) === 0n
      ? 0
      : Number((bi(pool.externalColpCredit) * 10_000n) / bi(pool.totalShares)),
  };
}

const countStatuses = (rows, getAccount) => {
  const out = {};
  for (const row of rows) {
    const s = statusName(getAccount(row).status);
    out[s] = (out[s] || 0) + 1;
  }
  return out;
};
const stuckRows = (rows, getAccount, openStatuses, now) => rows
  .map((row) => ({ pubkey: row.publicKey.toBase58(), account: getAccount(row) }))
  .filter(({ account }) => openStatuses.includes(statusName(account.status)))
  .map(({ pubkey, account }) => ({
    pubkey,
    status: statusName(account.status),
    vault: (account.lpVault || account.vault)?.toBase58?.(),
    owner: (account.initiator || account.user)?.toBase58?.(),
    amount: (account.wsxmrAmount || account.xmrAmount)?.toString?.(),
    timeout: account.timeout?.toString?.() ?? account.deadline?.toString?.(),
    expired: Number(account.timeout?.toString?.() ?? account.deadline?.toString?.() ?? 0) <= now,
  }));

async function tick() {
  const now = Math.floor(Date.now() / 1000);
  const errors = [];
  const fetchOne = async (label, fn) => {
    try { return await fn(); } catch (e) { errors.push(`${label}: ${e.message || e}`); return null; }
  };

  const globalState = await fetchOne('globalState', () => c.program.account.globalState.fetch(c.globalState));
  const pool = await fetchOne('marketPool', () => c.program.account.marketPool.fetch(c.marketPool));
  const vaultRows = await fetchOne('vaultScan', () => c.program.account.vault.all()) || [];
  const mintRows = await fetchOne('mintScan', () => c.program.account.mintRequest.all()) || [];
  const burnRows = await fetchOne('burnScan', () => c.program.account.burnRequest.all()) || [];
  const colpRows = await fetchOne('colpScan', () => c.program.account.coLpRequest.all()) || [];

  const vaults = vaultRows.map(({ publicKey, account: v }) => ({
    pubkey: publicKey.toBase58(),
    lp: v.lpAddress.toBase58(),
    debt: bi(v.normalizedDebt).toString(),
    pendingDebt: bi(v.pendingDebt).toString(),
    collateral: bi(v.collateralAmount).toString(),
    deployedCollateral: bi(v.deployedCollateral).toString(),
    coLpShares: bi(v.coLpShares).toString(),
    kickActive: !!v.kickActive,
    frozen: !!v.frozen,
  }));
  const risk = pool ? riskSnapshot(pool) : null;
  const openMints = stuckRows(mintRows, (r) => r.account, ['pending', 'keyProvided', 'ready', 'secretRevealed', 'keyCancelled', 'expiredReady'], now);
  const openBurns = stuckRows(burnRows, (r) => r.account, ['requested', 'proposed', 'committed'], now);
  const openCoLp = stuckRows(colpRows, (r) => r.account, ['requested'], now);
  const alerts = [];
  if (!risk?.active) alerts.push('endogenous_oracle_inactive_or_unavailable');
  if ((risk?.spotShortDeviationBps ?? 0) > 200) alerts.push('spot_short_twap_deviation_over_colp_guard');
  if (openMints.some((r) => r.expired)) alerts.push('expired_open_mint_requests');
  if (openBurns.some((r) => r.expired)) alerts.push('expired_open_burn_requests');
  if (openCoLp.some((r) => r.expired)) alerts.push('expired_open_colp_requests');
  if (vaults.some((v) => v.kickActive || v.frozen)) alerts.push('vault_kick_or_freeze_active');
  if (globalState && Number(globalState.mintPaused) !== 0) alerts.push('mint_paused');
  if (errors.length) alerts.push('rpc_or_scan_errors');

  const row = {
    ts: new Date().toISOString(),
    epoch: now,
    programId: c.programId.toBase58(),
    global: globalState && {
      totalDebt: bi(globalState.globalTotalDebt).toString(),
      nonce: bi(globalState.requestNonce).toString(),
      mintPaused: Number(globalState.mintPaused),
      pendingSol: bi(globalState.globalPendingSol).toString(),
    },
    market: pool && {
      collateralReserve: bi(pool.collateralReserve).toString(),
      wsxmrReserve: bi(pool.wsxmrReserve).toString(),
      totalShares: bi(pool.totalShares).toString(),
      externalColpCredit: bi(pool.externalColpCredit).toString(),
      pendingMintDebt: bi(pool.pendingMintDebt).toString(),
      lastUpdate: pool.lastUpdate.toString(),
      oracleStaleSeconds: now - Number(pool.lastUpdate.toString()),
      risk,
    },
    vaults: {
      count: vaults.length,
      kickActive: vaults.filter((v) => v.kickActive).length,
      frozen: vaults.filter((v) => v.frozen).length,
      totalPendingDebt: vaults.reduce((a, v) => a + BigInt(v.pendingDebt), 0n).toString(),
    },
    requests: {
      mints: { counts: countStatuses(mintRows, (r) => r.account), open: openMints },
      burns: { counts: countStatuses(burnRows, (r) => r.account), open: openBurns },
      coLp: { counts: countStatuses(colpRows, (r) => r.account), open: openCoLp },
    },
    alerts,
    errors,
  };

  fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
  fs.appendFileSync(LOG_PATH, JSON.stringify(row) + '\n');
  console.log(
    `${row.ts} oracle=${risk?.active ? 'active' : 'inactive'} spot=${risk?.spot} dev=${risk?.spotShortDeviationBps}bps ` +
    `debt=${row.global?.totalDebt} vaults=${row.vaults.count} openMint=${openMints.length} openBurn=${openBurns.length} openCoLp=${openCoLp.length} ` +
    `alerts=${alerts.length ? alerts.join(',') : 'none'}`
  );
  if (errors.length) console.error('scan errors:', errors.join(' | '));
}

while (true) {
  try { await tick(); } catch (e) { console.error('monitor tick failed:', e.message || e); }
  if (ONCE) break;
  await sleep(LOOP_SECONDS * 1000);
}
