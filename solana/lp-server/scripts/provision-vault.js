// provision-vault.js — idempotent LP vault provisioning (create + threshold + fee
// metrics + collateral deposit). Safe to re-run; only fills gaps.
// Usage: node scripts/provision-vault.js [depositSol] [thresholdSolPerWsxmr]
//   defaults: 3 SOL deposit, 15 SOL/wsXMR threshold
import { SystemProgram, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, getAccount } from '@solana/spl-token';
import BN from 'bn.js';
import { WrapSynthClient, wsol } from '../../client/client.js';
import { sendAndConfirm } from '../../client/connection.js';
import { loadConfig } from '../../client/config.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const { cluster } = loadConfig();
if (cluster !== 'devnet' && (!process.env.LP_KEYPAIR || !process.argv[2] || !process.argv[3])) {
  throw new Error('Outside devnet, explicitly specify LP_KEYPAIR, deposit SOL and threshold SOL/wsXMR');
}
const c = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || new URL('../lp-devnet-keypair.json', import.meta.url).pathname);
const lp = c.payer;
const vaultPda = c.vaultPda(lp.publicKey);
const vaultCollateralEscrow = c.vaultCollateralEscrow(vaultPda);
const send = (tx, s) => sendAndConfirm(c.conn, tx, s);

const depositAmt = Number(process.argv[2] ?? '3');
const thresholdSol = Number(process.argv[3] ?? '15');
const MINT_FEE_BPS = 100;
const BURN_REWARD_BPS = 50;
// Beta operational baseline from the mainnet-readiness audit: interactive
// handshakes need a full day of LP recovery time, and dust burns must not be
// able to occupy all 50 burn slots for only 0.01 wsXMR each.
const BETA_TIMEOUT_SECONDS = 86_400;
const MIN_BURN_WSXMR_RAW = BigInt(process.env.MIN_BURN_WSXMR_RAW || 10_000_000); // 0.1 wsXMR
if (!c.isNativeWsol || !(depositAmt > 0) || !(thresholdSol >= 15) ||
    !Number.isSafeInteger(Math.round(depositAmt * 1e9)) || !Number.isSafeInteger(Math.round(thresholdSol * 1e9)) ||
    MIN_BURN_WSXMR_RAW < 1_000_000n || MIN_BURN_WSXMR_RAW > 100_000_000n) {
  throw new Error('Expected WSOL, a positive deposit, threshold >= 15 SOL and burn minimum 0.01-1 wsXMR');
}
const genesis = { devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' };
if (!Object.hasOwn(genesis, cluster) || await c.conn.getGenesisHash() !== genesis[cluster]) {
  throw new Error('Provisioning RPC does not match the configured cluster');
}

console.log('lp:', lp.publicKey.toBase58(), 'vault:', vaultPda.toBase58());
console.log('lp SOL balance:', ((await c.conn.getBalance(lp.publicKey)) / 1e9).toFixed(4));

if (!(await c.conn.getAccountInfo(vaultPda))) {
  const global = await c.program.account.globalState.fetch(c.globalState);
  const entry = Number(global.vaultAllowlistEnabled) ? c.vaultAllowlistPda(lp.publicKey) : null;
  if (entry && !(await c.program.account.vaultAllowlistEntry.fetchNullable(entry))?.allowed) {
    throw new Error('Vault creation currently requires governance admission for this LP');
  }
  console.log('[vault] creating');
  const createIx = await c.program.methods.createVault().accounts({
    lp: lp.publicKey, vault: vaultPda, globalState: c.globalState,
    vaultAllowlistEntry: entry,
    collateralMint: c.collateralMint,
    vaultCollateralEscrow,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).instruction();
  await send(new Transaction().add(createIx), [lp]);
  console.log('[vault] created');
} else {
  console.log('[vault] exists');
}

let v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
const thresholdRaw = BigInt(Math.round(thresholdSol * 1e9));
if (BigInt(v.thresholdLamportsPerWsxmr.toString()) < thresholdRaw) {
  await c.rpcIx(c.program.methods.setThreshold(new BN(thresholdRaw.toString())).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  console.log('[vault] threshold set to', thresholdSol, 'SOL/wsXMR');
}
if (v.mintFeeBps !== MINT_FEE_BPS || v.burnRewardBps !== BURN_REWARD_BPS) {
  await c.rpcIx(c.program.methods.setVaultMarketMetrics(MINT_FEE_BPS, BURN_REWARD_BPS).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  console.log('[vault] fee metrics set: mint 100bps burn-reward 50bps');
}
if (BigInt(v.minBurnAmount.toString()) < MIN_BURN_WSXMR_RAW) {
  await c.rpcIx(c.program.methods.setMinBurnAmount(new BN(MIN_BURN_WSXMR_RAW.toString())).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  console.log('[vault] minimum burn set to', MIN_BURN_WSXMR_RAW.toString(), 'raw wsXMR units');
}
if (Number(v.mintTimeoutSeconds.toString()) !== BETA_TIMEOUT_SECONDS) {
  await c.rpcIx(c.program.methods.setMintTimeout(new BN(BETA_TIMEOUT_SECONDS)).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  console.log('[vault] mint timeout set to 86400s');
}
if (Number(v.burnTimeoutSeconds.toString()) !== BETA_TIMEOUT_SECONDS) {
  await c.rpcIx(c.program.methods.setBurnTimeout(new BN(BETA_TIMEOUT_SECONDS)).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  console.log('[vault] burn timeout set to 86400s');
}

v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
const scale = 10 ** c.collateralDecimals;
const targetRaw = BigInt(Math.round(depositAmt * scale));
const free = BigInt(v.collateralAmount.toString()) - BigInt(v.lockedCollateral.toString());
if (free < targetRaw) {
  const need = targetRaw - free;
  const lpCollAta = wsol.wsolAtaOf(lp.publicKey);
  let existing = 0n;
  try { existing = BigInt((await getAccount(c.conn, lpCollAta, undefined, TOKEN_PROGRAM_ID)).amount.toString()); } catch {}
  const wrapIxs = c.isNativeWsol
    ? wsol.wrapSolInstructions(lp.publicKey, need, c.collateralMint, existing)
    : [];
  const tx = await c.program.methods.depositCollateral(new BN(need.toString())).accounts({
    kickerPendingReturns: null,
    programCollateralPool: null,
    lp: lp.publicKey, vault: vaultPda, globalState: c.globalState,
    marketPool: c.marketPool,
    collateralMint: c.collateralMint,
    lpCollateralAta: lpCollAta,
    vaultCollateralEscrow,
    auction: null, bondEscrow: null, kickerPendingReturns: null, programCollateralPool: null,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
  }).transaction();
  tx.instructions.unshift(CU(200_000), ...wrapIxs);
  await send(tx, [lp]);
  console.log(`[vault] deposited ${(Number(need) / scale).toFixed(4)} SOL`);
} else {
  console.log('[vault] collateral already sufficient');
}

const final = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log('[vault] final: collateral', (Number(final.collateralAmount) / scale).toFixed(4),
  '| debt', (Number(final.normalizedDebt) / 1e8).toFixed(4),
  '| threshold', final.thresholdLamportsPerWsxmr.toString());
