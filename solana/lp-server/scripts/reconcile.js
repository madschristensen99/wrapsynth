// reconcile.js — independent financial reconciliation for the WrapSynth deployment.
// Read-only: never sends transactions. Reconstructs protocol-wide accounting
// directly from on-chain state and cross-checks the conservation invariants of
// docs/SOLANA_CDP_INVARIANTS.md (A1/A2 collateral conservation, B1-B3 debt and
// supply accounting) WITHOUT reusing the LP daemon's own bookkeeping, so shared
// implementation bugs are detectable.
//
// Usage:
//   node scripts/reconcile.js [--json]
// Env:
//   LP_KEYPAIR      keypair only used to build the read-only client (default ~/.config/solana/id.json)
//   DEVNET_CONFIG   cluster config path (default: client/devnet-config resolution)
//   GPA_URL         RPC used for getProgramAccounts scans (default public devnet)
//   RECONCILE_OUT   optional path — full JSON report is appended as one jsonl row
//
// Exit code 0 = all hard invariants hold, 1 = at least one hard violation,
// 2 = reconciliation itself incomplete (scan errors — result inconclusive).

import fs from 'fs';
import { WrapSynthClient, accounts } from '../../client/client.js';
import { collateralEscrowPda, marketCollateralVaultPda, marketWsxmrVaultPda } from '../../client/pdas.js';

const Q64 = 1n << 64n;
const E18 = 1_000_000_000_000_000_000n;
const bi = (x) => BigInt(x?.toString?.() ?? x ?? 0);
const statusName = (s) => accounts.statusName(s) || 'unknown';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const JSON_OUT = process.argv.includes('--json');

const keypairFile = process.env.LP_KEYPAIR || `${process.env.HOME}/.config/solana/id.json`;
const c = WrapSynthClient.fromDevnet(keypairFile, process.env.DEVNET_CONFIG);

// Same GPA failover pattern as devnet-soak-monitor: filtered program scans go
// through a GPA-capable public provider, single-account reads use the config RPC.
const { Connection } = await import('@solana/web3.js');
const gpaConn = new Connection(process.env.GPA_URL || 'https://api.devnet.solana.com', 'confirmed');
const gpa = gpaConn.getProgramAccounts.bind(gpaConn);
c.conn.getProgramAccounts = async (...args) => {
  let last;
  for (let i = 0; i < Number(process.env.GPA_RETRIES || 4); i++) {
    try { return await gpa(...args); } catch (e) { last = e; await sleep(Number(process.env.GPA_RETRY_DELAY_MS || 4000)); }
  }
  throw last;
};

const hard = [];   // invariant violations — accounting integrity uncertain
const soft = [];   // discrepancies that may have legitimate explanations
const errors = []; // scan failures — reconciliation incomplete

async function fetchOne(label, fn) {
  try { return await fn(); } catch (e) { errors.push(`${label}: ${e.message || e}`); return null; }
}

/** Token-account balance in base units; null if the account is missing/unparseable. */
async function tokenBalance(label, pubkey) {
  return fetchOne(label, async () => {
    const r = await c.conn.getTokenAccountBalance(pubkey);
    return BigInt(r.value.amount);
  });
}

// ── Scans ─────────────────────────────────────────────────────────────────
const [globalState, pool, vaultRows, mintRows, burnRows, colpPosRows, pendingRows] = await Promise.all([
  fetchOne('globalState', () => c.program.account.globalState.fetch(c.globalState)),
  fetchOne('marketPool', () => c.program.account.marketPool.fetch(c.marketPool)),
  fetchOne('vaultScan', () => c.program.account.vault.all()),
  fetchOne('mintScan', () => c.program.account.mintRequest.all()),
  fetchOne('burnScan', () => c.program.account.burnRequest.all()),
  fetchOne('coLpPositionScan', () => c.program.account.coLpPosition.all()),
  fetchOne('pendingReturnsScan', () => c.program.account.pendingReturns.all()),
]);

const supply = await fetchOne('wsxmrSupply', async () => {
  const s = await c.conn.getTokenSupply(c.wsxmrMint);
  return BigInt(s.value.amount);
});

// ── Debt accounting (B1/B2) ───────────────────────────────────────────────
// The debt index is fixed at 1e18 in production, but scale anyway so a future
// index change does not silently invalidate this reconciler.
const index = globalState ? bi(globalState.globalDebtIndex) : E18;
const vaults = (vaultRows || []).map(({ publicKey, account: v }) => ({
  pubkey: publicKey,
  lp: v.lpAddress,
  normalizedDebt: bi(v.normalizedDebt),
  actualDebt: (bi(v.normalizedDebt) * index) / E18,
  pendingDebt: bi(v.pendingDebt),
  pendingBurnDebt: bi(v.pendingBurnDebt),
  abandonedBurnDebt: bi(v.abandonedBurnDebt),
  collateralAmount: bi(v.collateralAmount),
  lockedCollateral: bi(v.lockedCollateral),
  burnLockedCollateral: bi(v.burnLockedCollateral),
  deployedCollateral: bi(v.deployedCollateral),
  deployedWsxmr: bi(v.deployedWsxmr),
  kickActive: !!v.kickActive,
  frozen: !!v.frozen,
}));

const sumActualDebt = vaults.reduce((a, v) => a + v.actualDebt, 0n);
const globalTotalDebt = globalState ? bi(globalState.globalTotalDebt) : 0n;
const globalBadDebt = globalState ? bi(globalState.globalBadDebt) : 0n;
const globalPendingBurnDebt = globalState ? bi(globalState.globalPendingBurnDebt) : 0n;
const globalPendingCollateral = globalState ? bi(globalState.globalPendingCollateral) : 0n;
const globalPendingSol = globalState ? bi(globalState.globalPendingSol) : 0n;

if (globalState && vaultRows) {
  if (sumActualDebt !== globalTotalDebt) {
    hard.push(`B2 debt mismatch: sum of vault actual debt ${sumActualDebt} != global_total_debt ${globalTotalDebt} (delta ${sumActualDebt - globalTotalDebt})`);
  }
  if (globalState && bi(globalState.vaultCount) < BigInt(vaults.length)) {
    soft.push(`vault_count ${bi(globalState.vaultCount)} < scanned vaults ${vaults.length} (scan should never exceed the counter)`);
  }
}

// ── Supply backing (B3) ───────────────────────────────────────────────────
// Every minted wsXMR corresponds to outstanding vault debt; burn settlement
// reduces both. Supply may exceed debt by (a) global_bad_debt from liquidation
// shortfalls and (b) debtless excess returned to LPs on co-LP unwind. Supply
// BELOW debt is never legitimate.
let supplyReport = null;
if (supply != null && globalState) {
  const float = supply - globalTotalDebt;
  supplyReport = {
    supply: supply.toString(),
    totalDebt: globalTotalDebt.toString(),
    floatOverDebt: float.toString(),
    accountedBadDebt: globalBadDebt.toString(),
    unexplainedFloat: (float - globalBadDebt).toString(),
  };
  if (supply < globalTotalDebt) {
    hard.push(`B3 supply ${supply} < global_total_debt ${globalTotalDebt} — ${globalTotalDebt - supply} wsXMR of debt has no corresponding token supply`);
  }
}

// ── Per-vault collateral conservation (A2) ────────────────────────────────
const vaultReports = [];
for (const v of vaults) {
  const escrow = c.vaultCollateralEscrow(v.pubkey);
  const bal = await tokenBalance(`escrow ${v.pubkey.toBase58()}`, escrow);
  const rep = {
    vault: v.pubkey.toBase58(),
    lp: v.lp.toBase58(),
    actualDebt: v.actualDebt.toString(),
    collateralAmount: v.collateralAmount.toString(),
    escrowBalance: bal?.toString() ?? null,
    lockedCollateral: v.lockedCollateral.toString(),
    deployedCollateral: v.deployedCollateral.toString(),
    kickActive: v.kickActive,
    frozen: v.frozen,
  };
  if (bal != null) {
    if (bal !== v.collateralAmount) {
      // Donations can only ever make the balance EXCEED the ledger.
      if (bal > v.collateralAmount) {
        soft.push(`vault ${rep.vault}: escrow balance ${bal} exceeds collateral_amount ${v.collateralAmount} by ${bal - v.collateralAmount} (donation or unaccounted transfer)`);
      } else {
        hard.push(`A2 vault ${rep.vault}: escrow balance ${bal} < collateral_amount ${v.collateralAmount} — ${v.collateralAmount - bal} lamports of ledger collateral missing from escrow`);
      }
    }
  } else {
    errors.push(`escrow balance unavailable for vault ${rep.vault}`);
  }
  if (v.lockedCollateral > v.collateralAmount) {
    hard.push(`A2 vault ${rep.vault}: locked_collateral ${v.lockedCollateral} > collateral_amount ${v.collateralAmount}`);
  }
  if (v.burnLockedCollateral > v.lockedCollateral) {
    hard.push(`vault ${rep.vault}: burn_locked_collateral ${v.burnLockedCollateral} > locked_collateral ${v.lockedCollateral}`);
  }
  vaultReports.push(rep);
}

// ── Market pool reserve conservation ─────────────────────────────────────
let poolReport = null;
if (pool) {
  const collVault = marketCollateralVaultPda(c.programId);
  const wsxmrVault = marketWsxmrVaultPda(c.programId);
  const [collBal, wsxmrBal] = await Promise.all([
    tokenBalance('market collateral vault', collVault),
    tokenBalance('market wsxmr vault', wsxmrVault),
  ]);
  const collReserve = bi(pool.collateralReserve);
  const wsxmrReserve = bi(pool.wsxmrReserve);
  const collFees = bi(pool.collateralFeesUnclaimed);
  const wsxmrFees = bi(pool.wsxmrFeesUnclaimed);
  poolReport = {
    collateralReserve: collReserve.toString(),
    collateralFeesUnclaimed: collFees.toString(),
    collateralVaultBalance: collBal?.toString() ?? null,
    collateralSurplusOverReserve: collBal != null ? (collBal - collReserve).toString() : null,
    wsxmrReserve: wsxmrReserve.toString(),
    wsxmrFeesUnclaimed: wsxmrFees.toString(),
    wsxmrVaultBalance: wsxmrBal?.toString() ?? null,
    wsxmrSurplusOverReserve: wsxmrBal != null ? (wsxmrBal - wsxmrReserve).toString() : null,
  };
  // Reserve accounting includes swap fees in full (collateral_reserve += amount_in);
  // the fees_unclaimed ledgers are sub-allocations INSIDE the reserve, so the
  // exact conservation equality is token balance == reserve, and unclaimed fees
  // can never legitimately exceed the reserve they are allocated from.
  if (collBal != null) {
    if (collBal < collReserve) hard.push(`A1 market collateral vault balance ${collBal} < collateral_reserve ${collReserve} — pool is missing collateral`);
    else if (collBal !== collReserve) soft.push(`market collateral vault balance ${collBal} != collateral_reserve ${collReserve} (delta ${collBal - collReserve} — donation or unaccounted transfer)`);
  }
  if (collFees > collReserve) hard.push(`collateral_fees_unclaimed ${collFees} > collateral_reserve ${collReserve} — fee ledger exceeds the reserve it is allocated from`);
  if (wsxmrBal != null) {
    if (wsxmrBal < wsxmrReserve) hard.push(`A1 market wsxmr vault balance ${wsxmrBal} < wsxmr_reserve ${wsxmrReserve} — pool is missing wsXMR`);
    else if (wsxmrBal !== wsxmrReserve) soft.push(`market wsxmr vault balance ${wsxmrBal} != wsxmr_reserve ${wsxmrReserve} (delta ${wsxmrBal - wsxmrReserve} — donation or unaccounted transfer)`);
  }
  if (wsxmrFees > wsxmrReserve) hard.push(`wsxmr_fees_unclaimed ${wsxmrFees} > wsxmr_reserve ${wsxmrReserve} — fee ledger exceeds the reserve it is allocated from`);
}

// ── PendingReturns / program collateral pool conservation ────────────────
let pendingReport = null;
if (pendingRows && globalState) {
  const sumCollateral = pendingRows.reduce((a, r) => a + bi(r.account.collateralAmount), 0n);
  const sumSol = pendingRows.reduce((a, r) => a + bi(r.account.solAmount), 0n);
  const poolPda = collateralEscrowPda(c.programId);
  const poolBal = await tokenBalance('program collateral pool', poolPda);
  pendingReport = {
    accounts: pendingRows.length,
    sumPendingCollateral: sumCollateral.toString(),
    globalPendingCollateral: globalPendingCollateral.toString(),
    sumPendingSol: sumSol.toString(),
    globalPendingSol: globalPendingSol.toString(),
    programCollateralPoolBalance: poolBal?.toString() ?? null,
  };
  if (sumCollateral !== globalPendingCollateral) {
    hard.push(`pending-returns mismatch: sum of PendingReturns collateral ${sumCollateral} != global_pending_collateral ${globalPendingCollateral} (delta ${sumCollateral - globalPendingCollateral})`);
  }
  if (sumSol !== globalPendingSol) {
    soft.push(`sum of PendingReturns sol ${sumSol} != global_pending_sol ${globalPendingSol} (delta ${sumSol - globalPendingSol})`);
  }
  if (poolBal != null && poolBal < globalPendingCollateral) {
    hard.push(`program collateral pool balance ${poolBal} < global_pending_collateral ${globalPendingCollateral} — queued withdrawals are unbacked`);
  }
}

// ── In-flight settlement obligations ─────────────────────────────────────
// MintStatus: invalid/pending/keyProvided/ready/secretRevealed/completed/cancelled/keyCancelled/expiredReady
// (expiredReady is NON-terminal: a ready mint whose timeout lapsed, still resolving)
const TERMINAL_MINT = new Set(['completed', 'cancelled', 'keyCancelled']);
// BurnStatus: invalid/requested/proposed/committed/completed/slashed/cancelled
const TERMINAL_BURN = new Set(['completed', 'slashed', 'cancelled']);
const openMints = (mintRows || []).filter((r) => !TERMINAL_MINT.has(statusName(r.account.status)));
const openBurns = (burnRows || []).filter((r) => !TERMINAL_BURN.has(statusName(r.account.status)));
const now = Math.floor(Date.now() / 1000);
const obligationReport = {
  openMintCount: openMints.length,
  openMintWsxmr: openMints.reduce((a, r) => a + bi(r.account.wsxmrAmount), 0n).toString(),
  sumVaultPendingDebt: vaults.reduce((a, v) => a + v.pendingDebt, 0n).toString(),
  expiredOpenMints: openMints.filter((r) => Number(r.account.timeout?.toString?.() ?? 0) <= now).length,
  openBurnCount: openBurns.length,
  openBurnWsxmr: openBurns.reduce((a, r) => a + bi(r.account.wsxmrAmount), 0n).toString(),
  globalPendingBurnDebt: globalPendingBurnDebt.toString(),
  sumVaultPendingBurnDebt: vaults.reduce((a, v) => a + v.pendingBurnDebt, 0n).toString(),
  sumVaultAbandonedBurnDebt: vaults.reduce((a, v) => a + v.abandonedBurnDebt, 0n).toString(),
  expiredOpenBurns: openBurns.filter((r) => Number(r.account.deadline?.toString?.() ?? 0) <= now).length,
};
if (globalState) {
  const sumVaultBurn = vaults.reduce((a, v) => a + v.pendingBurnDebt, 0n);
  if (sumVaultBurn !== globalPendingBurnDebt) {
    soft.push(`sum of vault pending_burn_debt ${sumVaultBurn} != global_pending_burn_debt ${globalPendingBurnDebt} (delta ${sumVaultBurn - globalPendingBurnDebt})`);
  }
}

// ── co-LP deployment cross-check (informational) ─────────────────────────
const colpByVault = {};
for (const r of colpPosRows || []) {
  if (!r.account.active) continue;
  const key = r.account.vault.toBase58();
  colpByVault[key] = colpByVault[key] || { positions: 0, collateralOriginal: 0n, wsxmrOriginal: 0n };
  colpByVault[key].positions += 1;
  colpByVault[key].collateralOriginal += bi(r.account.collateralOriginal);
  colpByVault[key].wsxmrOriginal += bi(r.account.wsxmrOriginal);
}
const colpReport = Object.entries(colpByVault).map(([vault, x]) => ({
  vault,
  activePositions: x.positions,
  collateralOriginalSum: x.collateralOriginal.toString(),
  wsxmrOriginalSum: x.wsxmrOriginal.toString(),
}));

// ── Report ────────────────────────────────────────────────────────────────
const report = {
  ts: new Date().toISOString(),
  programId: c.programId.toBase58(),
  cluster: process.env.DEVNET_CONFIG || 'devnet-default',
  status: errors.length ? 'INCONCLUSIVE' : hard.length ? 'VIOLATION' : 'HEALTHY',
  debt: {
    sumVaultActualDebt: sumActualDebt.toString(),
    globalTotalDebt: globalTotalDebt.toString(),
    globalBadDebt: globalBadDebt.toString(),
    debtIndex: index.toString(),
  },
  supply: supplyReport,
  vaults: vaultReports,
  marketPool: poolReport,
  pendingReturns: pendingReport,
  obligations: obligationReport,
  coLpPositions: colpReport,
  hardViolations: hard,
  softDiscrepancies: soft,
  scanErrors: errors,
};

if (process.env.RECONCILE_OUT) {
  fs.appendFileSync(process.env.RECONCILE_OUT, JSON.stringify(report) + '\n');
}

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const f = (x, dec) => x == null ? 'n/a' : (Number(x) / 10 ** dec).toFixed(dec);
  console.log('WRAPSYNTH FINANCIAL RECONCILIATION');
  console.log(`${report.ts}  program ${report.programId}`);
  console.log('');
  console.log(`Outstanding debt (sum vaults)   ${f(report.debt.sumVaultActualDebt, 8)} wsXMR`);
  console.log(`Outstanding debt (global)       ${f(report.debt.globalTotalDebt, 8)} wsXMR`);
  if (supplyReport) {
    console.log(`wsXMR total supply              ${f(supplyReport.supply, 8)} wsXMR`);
    console.log(`Float over debt                 ${f(supplyReport.floatOverDebt, 8)} wsXMR (bad debt ${f(supplyReport.accountedBadDebt, 8)}, unexplained/debtless ${f(supplyReport.unexplainedFloat, 8)})`);
  }
  console.log('');
  console.log(`Vaults                          ${vaultReports.length} (${vaultReports.filter((v) => v.kickActive).length} kicked, ${vaultReports.filter((v) => v.frozen).length} frozen)`);
  const totColl = vaultReports.reduce((a, v) => a + BigInt(v.collateralAmount), 0n);
  const totDeploy = vaultReports.reduce((a, v) => a + BigInt(v.deployedCollateral), 0n);
  console.log(`Idle collateral (ledger)        ${f(totColl.toString(), 9)} WSOL`);
  console.log(`Deployed co-LP collateral       ${f(totDeploy.toString(), 9)} WSOL`);
  if (poolReport) {
    console.log(`Pool collateral reserve         ${f(poolReport.collateralReserve, 9)} WSOL (vault balance ${f(poolReport.collateralVaultBalance, 9)})`);
    console.log(`Pool wsXMR reserve              ${f(poolReport.wsxmrReserve, 8)} wsXMR (vault balance ${f(poolReport.wsxmrVaultBalance, 8)})`);
  }
  if (pendingReport) {
    console.log(`Pending collateral withdrawals  ${f(pendingReport.sumPendingCollateral, 9)} WSOL across ${pendingReport.accounts} accounts (pool balance ${f(pendingReport.programCollateralPoolBalance, 9)})`);
  }
  console.log('');
  console.log(`Open mint requests              ${obligationReport.openMintCount} (${obligationReport.expiredOpenMints} expired)`);
  console.log(`Open burn requests              ${obligationReport.openBurnCount} (${obligationReport.expiredOpenBurns} expired)`);
  console.log('');
  console.log(`Hard violations                 ${hard.length}`);
  for (const h of hard) console.log(`  VIOLATION: ${h}`);
  console.log(`Soft discrepancies              ${soft.length}`);
  for (const s of soft) console.log(`  soft: ${s}`);
  console.log(`Scan errors                     ${errors.length}`);
  for (const e of errors) console.log(`  error: ${e}`);
  console.log('');
  console.log(`Accounting status               ${report.status}`);
}

process.exit(errors.length ? 2 : hard.length ? 1 : 0);
