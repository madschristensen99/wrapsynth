// lp-e2e.js — end-to-end driver against the RUNNING lp-server.
//
// Sets up our LP wallet's vault (idempotent), then initiates a mint as a fresh
// user and watches the LP server drive it: provide_lp_key → set_mint_ready →
// (user reveals) → finalize_mint. Run with the lp-server already up:
//
//   LP_KEYPAIR=~/.config/solana/id.json SKIP_DEPOSIT_VERIFICATION=1 \
//     node server.js            # terminal 1
//   node scripts/lp-e2e.js      # terminal 2

import { Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountInstruction, getAccount, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import { WrapSynthClient, secrets, accounts, wsol } from '../../client/client.js';
import { mintRequestPda, mintRequestId, burnRequestPda, burnRequestId } from '../../client/pdas.js';
import { sendAndConfirm } from '../../client/connection.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MINT_FEE_BPS = 100n;
const BURN_REWARD_BPS = 50n;
const VAULT_COLLATERAL_LAMPORTS = process.env.E2E_VAULT_COLLATERAL_LAMPORTS || '6000000000';

const c = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || (process.env.HOME + '/.config/solana/id.json'));
const lp = c.payer;
const vaultPda = c.vaultPda(lp.publicKey);
const vaultCollateralEscrow = c.vaultCollateralEscrow(vaultPda);
const send = (tx, s) => sendAndConfirm(c.conn, tx, s);
const rpcIx = (b, s) => c.rpcIx(b, s);
const tokenBal = async (ata) =>
  BigInt((await getAccount(c.conn, ata, undefined, TOKEN_2022_PROGRAM_ID)).amount.toString());
const ataOf = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
async function createAta(mint, owner, payer = lp) {
  const ata = ataOf(mint, owner);
  if (!(await c.conn.getAccountInfo(ata))) {
    await send(new Transaction().add(createAssociatedTokenAccountInstruction(
      payer.publicKey, ata, owner, mint, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)), [payer]);
  }
  return ata;
}
const statusOf = async (pda) =>
  accounts.statusName((await c.fetchRetry(() => c.program.account.mintRequest.fetch(pda))).status);

// Wrap native SOL into the LP WSOL ATA (deficit only) then deposit in one tx.
async function depositSolCollateral(amountBn) {
  const lpCollAta = wsol.wsolAtaOf(lp.publicKey);
  let existing = 0n;
  try { existing = BigInt((await getAccount(c.conn, lpCollAta, undefined, TOKEN_PROGRAM_ID)).amount.toString()); } catch {}
  const need = BigInt(amountBn.toString());
  const wrapIxs = wsol.wrapSolInstructions(lp.publicKey, need, c.collateralMint, existing);
  const tx = await c.program.methods.depositCollateral(amountBn).accounts({
    kickerPendingReturns: null,
    programCollateralPool: null,
    lp: lp.publicKey, vault: vaultPda, globalState: c.globalState,
    marketPool: c.marketPool,
    collateralMint: c.collateralMint,
    lpCollateralAta: lpCollAta,
    vaultCollateralEscrow, auction: null, bondEscrow: null,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
  }).transaction();
  tx.instructions.unshift(...wrapIxs);
  await send(tx, [lp]);
}

// ── 1. LP vault setup (idempotent) ─────────────────────────────────────────
console.log('lp:', lp.publicKey.toBase58(), 'vault:', vaultPda.toBase58());
if (!(await c.conn.getAccountInfo(vaultPda))) {
  console.log('[vault] creating');
  const rentFloor = await c.conn.getMinimumBalanceForRentExemption(0);
  const createIx = await c.program.methods.createVault().accounts({
    lp: lp.publicKey, vault: vaultPda, globalState: c.globalState,
    vaultAllowlistEntry: c.vaultAllowlistPda(lp.publicKey),
    collateralMint: c.collateralMint,
    vaultCollateralEscrow,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).instruction();
  await send(new Transaction().add(createIx, SystemProgram.transfer({
    fromPubkey: lp.publicKey, toPubkey: vaultCollateralEscrow, lamports: rentFloor })), [lp]);
  await rpcIx(c.program.methods.setVaultMarketMetrics(Number(MINT_FEE_BPS), Number(BURN_REWARD_BPS)).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
  await depositSolCollateral(new BN(VAULT_COLLATERAL_LAMPORTS));
  console.log(`[vault] configured + ${Number(VAULT_COLLATERAL_LAMPORTS) / 1e9} SOL deposited`);
} else {
  const v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
  console.log('[vault] exists — collateral:', v.collateralAmount.toString(), 'debt:', v.normalizedDebt.toString());
  if (v.collateralAmount.toString() === '0') {
    await depositSolCollateral(new BN(VAULT_COLLATERAL_LAMPORTS));
    console.log(`[vault] deposited ${Number(VAULT_COLLATERAL_LAMPORTS) / 1e9} SOL`);
  }
}

const vaultCfg = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
if (vaultCfg.mintFeeBps !== Number(MINT_FEE_BPS) || vaultCfg.burnRewardBps !== Number(BURN_REWARD_BPS)) {
  console.log('[vault] correcting fee config:', vaultCfg.mintFeeBps, vaultCfg.burnRewardBps);
  await rpcIx(c.program.methods.setVaultMarketMetrics(Number(MINT_FEE_BPS), Number(BURN_REWARD_BPS)).accounts({
    lp: lp.publicKey, vault: vaultPda,
  }), []);
}
const vaultCfgAfter = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
if (vaultCfgAfter.mintFeeBps !== Number(MINT_FEE_BPS) || vaultCfgAfter.burnRewardBps !== Number(BURN_REWARD_BPS)) {
  throw new Error(`vault fee config mismatch: mint=${vaultCfgAfter.mintFeeBps} burn=${vaultCfgAfter.burnRewardBps}`);
}

// ── 2. User + mint initiation ──────────────────────────────────────────────
const user = Keypair.generate();
console.log('user:', user.publicKey.toBase58());
if (process.env.E2E_USER_KEY_OUT) {
  const fs = await import('fs');
  fs.writeFileSync(process.env.E2E_USER_KEY_OUT, JSON.stringify(Array.from(user.secretKey)));
}
await send(new Transaction().add(SystemProgram.transfer({
  fromPubkey: lp.publicKey, toPubkey: user.publicKey, lamports: 0.05 * 1e9 })), [lp]);

const pr = c.pendingReturns(user.publicKey);
if (!(await c.conn.getAccountInfo(pr))) {
  await rpcIx(c.program.methods.initializePendingReturns().accounts({
    owner: user.publicKey, pendingReturns: pr, systemProgram: SystemProgram.programId,
  }), [user]);
}
const userWsxmrAta = await createAta(c.wsxmrMint, user.publicKey, lp);
await rpcIx(c.program.methods.setMinterWhitelist(user.publicKey, true).accounts({
  lp: lp.publicKey, vault: vaultPda }), []);

const userSecret = secrets.makeSecret();
const XMR_AMOUNT = BigInt(process.env.E2E_XMR_ATOMIC || (10n ** 11n).toString()); // default 0.1 XMR — sized for the current 3 SOL devnet vault
const MINT_WSXMR = XMR_AMOUNT / 10_000n;
const EXPECTED_MINT_FEE = MINT_WSXMR * MINT_FEE_BPS / 10_000n;
const EXPECTED_MINT_NET = MINT_WSXMR - EXPECTED_MINT_FEE;
const lpWsxmrAta = ataOf(c.wsxmrMint, lp.publicKey);
const lpWsxmrBefore = await tokenBal(lpWsxmrAta).catch(() => 0n);
const mintId = mintRequestId(
  user.publicKey, vaultPda, XMR_AMOUNT, userSecret.commitment,
  await c.nextNonce());
const mintPda = mintRequestPda(mintId, user.publicKey, c.programId);
console.log(`\n[mint] initiating ${Number(XMR_AMOUNT) / 1e12} XMR →`, mintPda.toBase58());
await rpcIx(c.program.methods.initiateMint(
  new BN(XMR_AMOUNT.toString()), Array.from(userSecret.commitment),
  Array.from(userSecret.pubKey), Array.from(mintId), 1000, new BN('18446744073709551615')
).accounts({
  initiator: user.publicKey, recipient: user.publicKey,
  vault: vaultPda, globalState: c.globalState, mintRequest: mintPda,
  griefingEscrow: c.solEscrow(),
  initiatorPendingReturns: pr,
}), [user]);
console.log('[mint] initiated — handing off to lp-server');

// ── 3. Watch the LP server drive: pending → keyProvided → ready ────────────
const waitStatus = async (want, timeoutS) => {
  for (let i = 0; i < timeoutS; i++) {
    await sleep(1000);
    const s = await statusOf(mintPda).catch(() => '?');
    if (s === want) return;
    if (i % 10 === 0) console.log(`  [${i}s] status: ${s} (want ${want})`);
    if (['completed', 'cancelled', 'keyCancelled'].includes(s) && s !== want)
      throw new Error('request resolved early: ' + s);
  }
  throw new Error(`timeout waiting for status ${want}`);
};

await waitStatus('keyProvided', 120);
console.log('[lp]  provide_lp_key landed');
await waitStatus('ready', 60);
console.log('[lp]  set_mint_ready landed (deposit verification skipped)');

// ── 4. User reveals → server finalizes ──────────────────────────────────────
await rpcIx(c.program.methods.revealSecret(Array.from(userSecret.secret))
  .preInstructions([CU(400_000)])
  .accounts({ caller: user.publicKey, mintRequest: mintPda }), [user]);
console.log('[user] secret revealed');
await waitStatus('completed', 60);
const bal = await tokenBal(userWsxmrAta);
const lpWsxmrAfter = await tokenBal(lpWsxmrAta);
if (bal !== EXPECTED_MINT_NET) {
  throw new Error(`mint fee assertion failed: user received ${bal}, expected ${EXPECTED_MINT_NET}`);
}
if (lpWsxmrAfter - lpWsxmrBefore !== EXPECTED_MINT_FEE) {
  throw new Error(`mint fee assertion failed: LP fee delta ${lpWsxmrAfter - lpWsxmrBefore}, expected ${EXPECTED_MINT_FEE}`);
}
console.log(`\n[mint] DONE — user received ${Number(bal) / 1e8} wsXMR and LP fee delta was ${Number(lpWsxmrAfter - lpWsxmrBefore) / 1e8} wsXMR`);

// ── 5. Burn handshake: request → server proposes → user confirms → finalize ─
const BURN_WSXMR = BigInt(process.env.E2E_BURN_WSXMR_RAW || '5000000'); // default 0.05 wsXMR
const burnId = burnRequestId(user.publicKey, vaultPda, BURN_WSXMR, await c.nextNonce());
const burnPda = burnRequestPda(burnId, user.publicKey, c.programId);
const burnStatusOf = async () =>
  accounts.statusName((await c.fetchRetry(() => c.program.account.burnRequest.fetch(burnPda))).status);
const waitBurnStatus = async (want, timeoutS) => {
  for (let i = 0; i < timeoutS; i++) {
    await sleep(1000);
    const s = await burnStatusOf().catch(() => '?');
    if (s === want) return;
    if (i % 10 === 0) console.log(`  [${i}s] burn status: ${s} (want ${want})`);
    if (['slashed', 'cancelled', 'completed'].includes(s) && s !== want)
      throw new Error('burn resolved early: ' + s);
  }
  throw new Error(`timeout waiting for burn status ${want}`);
};

console.log(`\n[burn] requesting ${Number(BURN_WSXMR) / 1e8} wsXMR burn`);
const userBurn = secrets.makeSecret();
const pendingCollateralBeforeBurn = BigInt((await c.fetchRetry(() => c.program.account.pendingReturns.fetch(pr))).collateralAmount.toString());
await rpcIx(c.program.methods.requestBurn(
  new BN(BURN_WSXMR.toString()), Array.from(userBurn.commitment),
  Array.from(userBurn.pubKey), Array.from(userBurn.pubKey), Array.from(burnId), 0)
  .accounts({
    user: user.publicKey, vault: vaultPda, globalState: c.globalState, marketPool: c.marketPool, burnRequest: burnPda, userPendingReturns: c.pendingReturns(user.publicKey),
    wsxmrMint: c.wsxmrMint, userWsxmrAta,
    tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }), [user]);
console.log('[burn] requested — handing off to lp-server');

await waitBurnStatus('proposed', 120);
console.log('[lp]  propose_hash landed');

// Devnet: SKIP_BURN_XMR_SEND means no real XMR — user confirms blind.
await rpcIx(c.program.methods.confirmMoneroLock().accounts({
  user: user.publicKey, burnRequest: burnPda, globalState: c.globalState }), [user]);
console.log('[user] confirmed monero lock (devnet — no real XMR)');
await waitBurnStatus('completed', 60);

const burnAcct = await c.fetchRetry(() => c.program.account.burnRequest.fetch(burnPda));
const thresholdAtRequest = BigInt(burnAcct.thresholdAtRequest.toString());
const parCollateral = BURN_WSXMR * thresholdAtRequest / 100_000_000n;
const expectedBurnReward = parCollateral * BURN_REWARD_BPS / 10_000n;
if (expectedBurnReward <= 0n) throw new Error('burn reward assertion setup failed: expected reward is zero');
if (BigInt(burnAcct.rewardCollateral.toString()) !== expectedBurnReward) {
  throw new Error(`burn reward lock mismatch: ${burnAcct.rewardCollateral.toString()}, expected ${expectedBurnReward}`);
}
const v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
const prAcct = await c.fetchRetry(() => c.program.account.pendingReturns.fetch(pr));
const pendingCollateralDelta = BigInt(prAcct.collateralAmount.toString()) - pendingCollateralBeforeBurn;
if (pendingCollateralDelta !== expectedBurnReward) {
  throw new Error(`burn reward payout mismatch: pending collateral delta ${pendingCollateralDelta}, expected ${expectedBurnReward}`);
}
console.log(`\nDONE — debt: ${Number(v.normalizedDebt) / 1e8} wsXMR | collateral: ${Number(v.collateralAmount) / 1e9} | locked: ${v.lockedCollateral.toString()} | user pending returns: ${prAcct.collateralAmount.toString()} | burn reward verified: ${expectedBurnReward}`);
