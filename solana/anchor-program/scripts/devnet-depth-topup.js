#!/usr/bin/env node
// devnet-depth-topup.js — add depth-buffer positions on fresh vaults using
// spare off-pool wsXMR supply. Deepens the pool so keeper-driven price
// correction can't push depth under the activation floor (value scales with
// sqrt(price)). Not for fresh deployments — use devnet-seed.js there.
"use strict";
const fs = require("fs");
const path = require("path");
const { keccak_256 } = require("@noble/hashes/sha3");
const { PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction, getAssociatedTokenAddressSync, getAccount,
} = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const L = require("./devnet-lib");

const cfg = JSON.parse(fs.readFileSync(path.join(L.KEY_DIR, "devnet-config.json"), "utf8"));
const admin = L.adminKeypair();
const conn = L.conn;
const program = L.loadProgram(admin);
const BN = anchor.BN;
const globalState = new PublicKey(cfg.globalState);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const collateralMint = new PublicKey(cfg.collateralMint);
const marketPool = new PublicKey(cfg.market.pool);
const marketCollateralVault = new PublicKey(cfg.market.collateralVault);
const marketWsxmrVault = new PublicKey(cfg.market.wsxmrVault);
const colpRequestEscrow = new PublicKey(cfg.market.coLpRequestEscrow);
const COLLATERAL_UNIT = 1_000_000_000n;
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
const send = L.sendAndConfirm;
const START_INDEX = Number(process.env.TOPUP_START_INDEX || "10");
const N_VAULTS = Number(process.env.TOPUP_VAULTS || "2");
const POS_WS = BigInt(process.env.TOPUP_POS_RAW || "4500000"); // 0.045 wsXMR per position

const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const le64i = (v) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const colpRequestId = (user, vault, wsxmr, minColl, deadline, nonce) =>
  Buffer.from(keccak_256(Buffer.concat([user.toBuffer(), vault.toBuffer(), le64(wsxmr), le64(minColl), le64i(deadline), le64(nonce)])));
const wsAta = (o) => getAssociatedTokenAddressSync(wsxmrMint, o, true, TOKEN_2022_PROGRAM_ID);
const collAta = (o) => getAssociatedTokenAddressSync(collateralMint, o, true, TOKEN_PROGRAM_ID);
const vaultOf = (o) => L.findPda([L.VAULT_SEED, o.toBuffer()]);
const vaultEscrowOf = (v) => L.findPda([L.VAULT_COLLATERAL_SEED, v.toBuffer()]);
const colpPositionOf = (vault, user, nonce) =>
  L.findPda([L.CO_LP_POSITION_SEED, vault.toBuffer(), user.toBuffer(), le64(nonce)]);
const colpRequestOf = (id, owner) => L.findPda([L.CO_LP_REQUEST_SEED, owner.toBuffer(), id]);
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, [payer, ...signers]);
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
async function createAtas(owner) {
  const tx = new Transaction();
  for (const [ata, mint, tp] of [
    [wsAta(owner), wsxmrMint, TOKEN_2022_PROGRAM_ID],
    [collAta(owner), collateralMint, TOKEN_PROGRAM_ID],
  ]) {
    if (!(await conn.getAccountInfo(ata)))
      tx.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata, owner, mint, tp, ASSOCIATED_TOKEN_PROGRAM_ID));
  }
  if (tx.instructions.length) await send(tx, [admin]);
}
async function ensureSol(kp, minLamports, fundLamports) {
  if ((await conn.getBalance(kp.publicKey)) < minLamports) {
    await send(new Transaction().add(SystemProgram.transfer({
      fromPubkey: admin.publicKey, toPubkey: kp.publicKey, lamports: fundLamports,
    })), [admin]);
  }
}
async function nonce() {
  return L.newRequestNonce();
}

async function main() {
  const user = L.keypairOrNew("smoke-user.json");
  const userWs = BigInt((await getAccount(conn, wsAta(user.publicKey), undefined, TOKEN_2022_PROGRAM_ID)).amount.toString());
  console.log("user spare wsXMR:", userWs.toString());
  const need = POS_WS * BigInt(N_VAULTS);
  if (userWs < need) throw new Error(`user needs ${need} raw wsXMR, has ${userWs}`);

  const pool = await program.account.marketPool.fetch(marketPool);
  const cr = BigInt(pool.collateralReserve.toString());
  const wr = BigInt(pool.wsxmrReserve.toString());
  const collPerPos = (POS_WS * cr + wr - 1n) / wr + COLLATERAL_UNIT / 50n;
  console.log("collateral per position:", (Number(collPerPos) / 1e9).toFixed(4), "SOL");

  for (let i = 0; i < N_VAULTS; i++) {
    const idx = START_INDEX + i;
    const lp = L.keypairOrNew(`dist-lp-${idx}.json`);
    console.log(`topup vault dist-lp-${idx}:`, lp.publicKey.toBase58());
    await ensureSol(lp, 0.03 * LAMPORTS_PER_SOL, 0.05 * LAMPORTS_PER_SOL);
    await createAtas(lp.publicKey);
    const vault = vaultOf(lp.publicKey);
    const vaultEscrow = vaultEscrowOf(vault);
    if (!(await conn.getAccountInfo(vault))) {
      await L.ensureVaultAllowlist(program, admin, lp.publicKey);
      await rpc(`create_vault_${idx}`, program.methods.createVault().accounts({
        lp: lp.publicKey, vault, globalState,
      vaultAllowlistEntry: L.findPda([L.VAULT_ALLOWLIST_SEED, lp.publicKey.toBuffer()]), collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }), [lp], lp);
    }
    const v = await program.account.vault.fetch(vault);
    const free = BigInt(v.collateralAmount.toString());
    if (free < collPerPos) {
      const topup = collPerPos - free;
      const ata = collAta(lp.publicKey);
      const bal = BigInt((await getAccount(conn, ata, undefined, TOKEN_PROGRAM_ID)).amount.toString()).valueOf();
      if (bal < topup) {
        await send(new Transaction().add(...L.wrapFundingIxs(admin.publicKey, lp.publicKey, topup - bal)), [admin]);
      }
      await rpc(`deposit_${idx}`, program.methods.depositCollateral(new BN(topup.toString())).accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: lp.publicKey, vault, globalState, marketPool, collateralMint,
        lpCollateralAta: ata, vaultCollateralEscrow: vaultEscrow,
        auction: null, bondEscrow: null, collateralTokenProgram: TOKEN_PROGRAM_ID,
      }), [lp], lp);
    }
    // user-requested position
    const n = await nonce();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 24 * 3600);
    const rid = colpRequestId(user.publicKey, vault, POS_WS, 1n, deadline, n);
    const reqPda = colpRequestOf(rid, user.publicKey);
    const posPda = colpPositionOf(vault, user.publicKey, n);
    await rpc(`colp_request_${idx}`, program.methods.requestCoLp(
      new BN(POS_WS.toString()), new BN("1"), new BN(deadline.toString()), Array.from(rid)
    ).accounts({
      user: user.publicKey, vault, globalState, marketPool, coLpRequest: reqPda, wsxmrMint,
      userWsxmrAta: wsAta(user.publicKey), colpRequestEscrow, marketCollateralVault, marketWsxmrVault,
      tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }), [user]);
    const poolMid = await program.account.marketPool.fetch(marketPool);
    const exactColl = (POS_WS * BigInt(poolMid.collateralReserve.toString()) + BigInt(poolMid.wsxmrReserve.toString()) - 1n) / BigInt(poolMid.wsxmrReserve.toString());
    await rpc(`colp_fulfill_${idx}`, program.methods.fulfillCoLp(new BN(exactColl.toString())).accounts({
      lp: lp.publicKey, vault, globalState, marketPool, coLpRequest: reqPda, coLpPosition: posPda,
      collateralMint, wsxmrMint, vaultCollateralEscrow: vaultEscrow, marketCollateralVault, marketWsxmrVault,
      colpRequestEscrow, collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [lp]);
  }

  const final = await program.account.marketPool.fetch(marketPool);
  const fcr = BigInt(final.collateralReserve.toString());
  const fwr = BigInt(final.wsxmrReserve.toString());
  console.log("final pool: collateral", (Number(fcr) / 1e9).toFixed(3), "SOL | wsXMR", (Number(fwr) / 1e8).toFixed(4),
    "| shares", final.totalShares.toString(), "| depth approx", (Number(fcr) * 2 / 1e9).toFixed(3), "SOL");
}
main().catch((e) => { console.error("FAILED:", e); process.exit(1); });
