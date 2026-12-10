// deposit-collateral.js — top up the LP vault's collateral (auto-wraps native SOL when collateral is WSOL).
// Usage: node scripts/deposit-collateral.js [amount]
import { ComputeBudgetProgram } from '@solana/web3.js';
import { getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import { WrapSynthClient, wsol } from '../../client/client.js';
import { auctionPda, auctionBondEscrowPda, pendingReturnsPda } from '../../client/pdas.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const c = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || new URL('../lp-devnet-keypair.json', import.meta.url).pathname);
const lp = c.payer;
const vaultPda = c.vaultPda(lp.publicKey);
const escrow = c.vaultCollateralEscrow(vaultPda);
const lpCollateralAta = getAssociatedTokenAddressSync(c.collateralMint, lp.publicKey, true, TOKEN_PROGRAM_ID);

const decimals = c.collateralDecimals;
const scale = 10 ** decimals;
const symbol = c.isNativeWsol ? 'SOL' : 'collateral';
const amt = parseFloat(process.argv[2] || '3');
const rawAmount = BigInt(Math.round(amt * scale));

const v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log('vault:', vaultPda.toBase58());
console.log(`collateral: ${(Number(v.collateralAmount) / scale).toFixed(4)} ${symbol} | debt: ${(Number(v.normalizedDebt) / 1e8).toFixed(4)} wsXMR | threshold: ${v.thresholdLamportsPerWsxmr.toString()}`);
console.log('lp SOL balance:', (await c.conn.getBalance(lp.publicKey) / 1e9).toFixed(4), 'SOL');

const existingWsol = c.isNativeWsol
  ? await getAccount(c.conn, lpCollateralAta, undefined, TOKEN_PROGRAM_ID).then((a) => BigInt(a.amount.toString())).catch(() => 0n)
  : 0n;
const pre = [CU(200_000), ...wsol.wrapSolInstructions(lp.publicKey, rawAmount, c.collateralMint, existingWsol)];

// Cure-aware account wiring (post-round-2 program rule): a deposit made while
// the vault is in GRACE must carry the auction, bond escrow, kicker pending
// returns, and program collateral pool. Passing nulls would still deposit but
// could never execute the cure/refund path — exactly the failure this script is
// often used to avoid during operations.
let auctionAcc = null;
const auctionKey = auctionPda(vaultPda, c.programId);
if (v.kickActive) {
  auctionAcc = await c.fetchRetry(() => c.program.account.auction.fetch(auctionKey)).catch(() => null);
}
await c.rpcIx(c.program.methods.depositCollateral(new BN(rawAmount.toString())).accounts({
  kickerPendingReturns: auctionAcc ? pendingReturnsPda(auctionAcc.kicker, c.programId) : null,
  programCollateralPool: auctionAcc ? c.programCollateralVault : null,
  lp: lp.publicKey,
  vault: vaultPda,
  globalState: c.globalState,
  marketPool: c.marketPool,
  collateralMint: c.collateralMint,
  lpCollateralAta,
  vaultCollateralEscrow: escrow,
  auction: auctionAcc ? auctionKey : null,
  bondEscrow: auctionAcc ? auctionBondEscrowPda(vaultPda, c.programId) : null,
  collateralTokenProgram: TOKEN_PROGRAM_ID,
}).preInstructions(pre), []);
console.log(`deposited ${amt} ${symbol}`);
const v2 = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log(`new collateral: ${(Number(v2.collateralAmount) / scale).toFixed(4)} ${symbol}`);
console.log(v.kickActive ? (v2.kickActive ? 'kick still active (deposit was insufficient or grace expired)' : 'kick cured — bond refund path executed') : 'no active kick');
