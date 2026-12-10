// devnet-micro-seed.js — bootstrap a small oracle-off market on a fresh devnet.
// Uses inventory already created by lp-e2e: the LP fee balance opens the tiny
// initial direct position, then a persistent smoke user escrows a larger
// user-requested position for the running LP crank to fulfill.
//
// This deliberately does NOT try to satisfy the 24h oracle activation floors.
// The launch configuration under test is oracle-off/static-threshold beta; the
// pool only needs enough liquidity for swap/peg code paths to be exercisable.

import { SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, getAccount } from '@solana/spl-token';
import BN from 'bn.js';
import crypto from 'crypto';
import fs from 'fs';
import { WrapSynthClient } from '../../client/client.js';
import { sendAndConfirm } from '../../client/connection.js';

const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const lpClient = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || new URL('../lp-devnet-keypair.json', import.meta.url).pathname);
const userKeyPath = process.env.MICRO_SEED_USER_KEYPAIR || '/tmp/wrapsynth-e2e-user.json';
if (!fs.existsSync(userKeyPath)) throw new Error(`missing smoke user keypair: ${userKeyPath} — run lp-e2e first`);
const userClient = WrapSynthClient.fromDevnet(userKeyPath);
const c = lpClient;
const lp = lpClient.payer;
const user = userClient.payer;
const vault = lpClient.vaultPda(lp.publicKey);
const wsAta = (owner) => getAssociatedTokenAddressSync(c.wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const wsBalance = async (owner) => {
  try { return BigInt((await getAccount(c.conn, wsAta(owner), undefined, TOKEN_2022_PROGRAM_ID)).amount.toString()); }
  catch { return 0n; }
};
const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const randomU64 = () => {
  let x = 0n;
  const b = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) x |= BigInt(b[i]) << BigInt(8 * i);
  return x === 0n ? 1n : x;
};
const WSXMR_UNIT = 100_000_000n;
const ratioLamportsPerWsxmr = BigInt(process.env.MICRO_SEED_RATIO_LAMPORTS || '12000000000');
const requestedWs = BigInt(process.env.MICRO_SEED_USER_WSXMR_RAW || '2000000'); // 0.02 wsXMR
const evidence = { startedAt: new Date().toISOString(), transactions: {} };

console.log('lp:', lp.publicKey.toBase58(), 'vault:', vault.toBase58());
console.log('user:', user.publicKey.toBase58());

const pool0 = await c.fetchRetry(() => c.program.account.marketPool.fetch(c.marketPool));
if (BigInt(pool0.totalShares.toString()) === 0n) {
  const lpWs = await wsBalance(lp.publicKey);
  const directWs = lpWs < BigInt(process.env.MICRO_SEED_DIRECT_WSXMR_RAW || '100000') ? lpWs : BigInt(process.env.MICRO_SEED_DIRECT_WSXMR_RAW || '100000');
  if (directWs <= 0n) throw new Error('LP has no wsXMR inventory for the initial direct position — run lp-e2e first');
  const directCollateral = (directWs * ratioLamportsPerWsxmr + WSXMR_UNIT - 1n) / WSXMR_UNIT;
  const nonce = randomU64();
  const pos = c.coLpPositionPda(vault, lp.publicKey, nonce);
  const tx = await c.program.methods.userOpenCoLp(
    new BN(directWs.toString()), new BN(directCollateral.toString()), new BN(nonce.toString())
  ).preInstructions([CU(400_000)]).accounts({
    lp: lp.publicKey,
    vault,
    globalState: c.globalState,
    marketPool: c.marketPool,
    coLpPosition: pos,
    collateralMint: c.collateralMint,
    wsxmrMint: c.wsxmrMint,
    vaultCollateralEscrow: c.vaultCollateralEscrow(vault),
    marketCollateralVault: c.marketCollateralVault,
    marketWsxmrVault: c.marketWsxmrVault,
    lpWsxmrAta: wsAta(lp.publicKey),
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).transaction();
  evidence.transactions.directOpen = await sendAndConfirm(c.conn, tx, [lp]);
  evidence.directOpen = { wsxmrRaw: directWs.toString(), collateralRaw: directCollateral.toString(), nonce: nonce.toString(), position: pos.toBase58() };
  console.log('[seed] direct pool position opened:', evidence.transactions.directOpen, evidence.directOpen);
} else {
  console.log('[seed] pool already has liquidity — skipping direct open');
}

const userWs = await wsBalance(user.publicKey);
if (userWs < requestedWs) throw new Error(`smoke user has ${userWs} raw wsXMR, needs ${requestedWs}`);
const requestId = crypto.randomBytes(32);
const nonce = BigInt('0x' + Buffer.from(requestId.subarray(0, 8)).reverse().toString('hex'));
const deadline = BigInt(Math.floor(Date.now() / 1000) + 2 * 60 * 60);
const reqPda = c.coLpRequestPda(requestId, user.publicKey);
if (!(await c.conn.getAccountInfo(reqPda))) {
  const tx = await c.program.methods.requestCoLp(
    new BN(requestedWs.toString()), new BN('1'), new BN(deadline.toString()), Array.from(requestId)
  ).preInstructions([CU(300_000)]).accounts({
    user: user.publicKey,
    vault,
    globalState: c.globalState,
    marketPool: c.marketPool,
    coLpRequest: reqPda,
    wsxmrMint: c.wsxmrMint,
    userWsxmrAta: wsAta(user.publicKey),
    colpRequestEscrow: c.coLpRequestEscrow,
    marketCollateralVault: c.marketCollateralVault,
    marketWsxmrVault: c.marketWsxmrVault,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).transaction();
  evidence.transactions.userRequest = await sendAndConfirm(userClient.conn, tx, [user]);
  evidence.userRequest = {
    request: reqPda.toBase58(), requestId: requestId.toString('hex'), positionNonce: nonce.toString(),
    wsxmrRaw: requestedWs.toString(), deadline: deadline.toString(),
    note: 'left in Requested state for the running LP crank to fulfill',
  };
  console.log('[seed] user co-LP request opened:', evidence.transactions.userRequest, evidence.userRequest);
} else {
  console.log('[seed] request already exists:', reqPda.toBase58());
}

evidence.completedAt = new Date().toISOString();
fs.writeFileSync('/tmp/wrapsynth-micro-seed-evidence.json', JSON.stringify(evidence, null, 2));
console.log('[seed] evidence written to /tmp/wrapsynth-micro-seed-evidence.json');
