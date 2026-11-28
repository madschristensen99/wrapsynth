// deposit-collateral.js — top up the devnet LP vault's SOL collateral.
// Usage: node scripts/deposit-collateral.js [solAmount]
import { ComputeBudgetProgram } from '@solana/web3.js';
import BN from 'bn.js';
import { WrapSynthClient } from '../../client/client.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const c = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || new URL('../lp-devnet-keypair.json', import.meta.url).pathname);
const lp = c.payer;
const vaultPda = c.vaultPda(lp.publicKey);
const escrow = c.vaultCollateralEscrow(vaultPda);

const solAmt = parseFloat(process.argv[2] || '3');
const lamports = BigInt(Math.round(solAmt * 1e9));

const v = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log('vault:', vaultPda.toBase58());
console.log('collateral:', (Number(v.collateralAmount)/1e9).toFixed(4), 'SOL | debt:', (Number(v.normalizedDebt)/1e8).toFixed(4), 'wsXMR | threshold:', v.thresholdLamportsPerWsxmr.toString());
console.log('lp balance:', (await c.conn.getBalance(lp.publicKey)/1e9).toFixed(4), 'SOL');

await c.rpcIx(c.program.methods.depositCollateral(new BN(lamports.toString())).accounts({
  lp: lp.publicKey, vault: vaultPda, globalState: c.globalState,
  vaultCollateralEscrow: escrow, auction: null, bondEscrow: null,
  systemProgram: (await import('@solana/web3.js')).SystemProgram.programId,
}).preInstructions([CU(200_000)]), []);
console.log(`deposited ${solAmt} SOL`);
const v2 = await c.fetchRetry(() => c.program.account.vault.fetch(vaultPda));
console.log('new collateral:', (Number(v2.collateralAmount)/1e9).toFixed(4), 'SOL');
