// deposit-collateral.js — top up the LP vault's collateral (auto-wraps native SOL when collateral is WSOL).
// Usage: node scripts/deposit-collateral.js [amount]
import { ComputeBudgetProgram } from '@solana/web3.js';
import { getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import BN from 'bn.js';
import { WrapSynthClient, wsol } from '../../client/client.js';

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

await c.rpcIx(c.program.methods.depositCollateral(new BN(rawAmount.toString())).accounts({
  kickerPendingReturns: null,
    programCollateralPool: null,
  lp: lp.publicKey,
  vault: vaultPda,
  globalState: c.globalState,
  marketPool: c.marketPool,
  collateralMint: c.collateralMint,
  lpCollateralAta,
  vaultCollateralEscrow: escrow,
  auction: null,
  bondEscrow: null,
  collateralTokenProgram: TOKEN_PROGRAM_ID,
}).preInstructions(pre), []);
console.log(`deposited ${amt} ${symbol}`);
const v2 = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log(`new collateral: ${(Number(v2.collateralAmount) / scale).toFixed(4)} ${symbol}`);
