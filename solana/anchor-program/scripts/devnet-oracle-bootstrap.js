#!/usr/bin/env node
// devnet-oracle-bootstrap.js — seed persistent, distributed external co-LP liquidity.
// This is intentionally separate from the fast smoke suite: positions stay open so
// the endogenous oracle can accumulate real time-weighted activation evidence.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { keccak_256 } = require("@noble/hashes/sha3");
const {
  SystemProgram,
  Transaction,
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
  getAccount,
} = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const L = require("./devnet-lib");

const cfg = JSON.parse(fs.readFileSync(path.join(L.KEY_DIR, "devnet-config.json"), "utf8"));
const admin = L.adminKeypair();
const conn = L.conn;
const program = L.loadProgram(admin);
const BN = anchor.BN;
const globalState = L.findPda([L.GLOBAL_STATE_SEED]);
const wsxmrMint = L.findPda([L.WSXMR_MINT_SEED]);
const collateralMint = new (require("@solana/web3.js").PublicKey)(cfg.collateralMint);
const marketPool = L.findPda([L.MARKET_POOL_SEED]);
const marketCollateralVault = L.findPda([L.MARKET_COLLATERAL_VAULT_SEED]);
const marketWsxmrVault = L.findPda([L.MARKET_WSXMR_VAULT_SEED]);
const colpRequestEscrow = L.findPda([L.CO_LP_REQUEST_ESCROW_SEED]);
const COLLATERAL_UNIT = 1_000_000_000n; // 1 SOL in lamports (9-decimal WSOL)
const WSXMR_UNIT = 100_000_000n;
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
const send = L.sendAndConfirm;
const le64u = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const le64i = (v) => { const b = Buffer.alloc(8); b.writeBigInt64LE(v); return b; };
const collAta = (owner) => getAssociatedTokenAddressSync(collateralMint, owner, true, TOKEN_PROGRAM_ID);
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const vaultOf = (owner) => L.findPda([L.VAULT_SEED, owner.toBuffer()]);
const vaultEscrowOf = (vault) => L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
const colpPositionOf = (vault, user, nonce) => L.findPda([L.CO_LP_POSITION_SEED, vault.toBuffer(), user.toBuffer(), le64u(nonce)]);
const colpRequestOf = (id, owner) => L.findPda([L.CO_LP_REQUEST_SEED, owner.toBuffer(), id]);
function colpRequestId(user, vault, wsxmr, minColl, deadline, nonce) {
  return Buffer.from(keccak_256(Buffer.concat([
    user.toBuffer(), vault.toBuffer(), le64u(wsxmr), le64u(minColl), le64i(deadline), le64u(nonce),
  ])));
}
async function nonce() {
  return L.newRequestNonce();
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
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, [payer, ...signers]);
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
async function ensureSol(kp, minLamports, fundLamports) {
  const bal = await conn.getBalance(kp.publicKey);
  if (bal < minLamports) {
    await send(new Transaction().add(SystemProgram.transfer({
      fromPubkey: admin.publicKey,
      toPubkey: kp.publicKey,
      lamports: fundLamports,
    })), [admin]);
  }
}
// WSOL has no mint authority: fund `owner`'s collateral ATA by wrapping admin
// native SOL into it (create ATA idempotent + transfer + SyncNative).
async function mintCollateral(owner, amount) {
  await send(new Transaction().add(
    ...L.wrapFundingIxs(admin.publicKey, owner, BigInt(amount))
  ), [admin]);
}

async function ensureVault(lp, collateralToDeposit) {
  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  if (!(await conn.getAccountInfo(vault))) {
    await L.ensureVaultAllowlist(program, admin, lp.publicKey);
    await rpc(`create_bootstrap_vault_${lp.publicKey.toBase58().slice(0, 4)}`, program.methods.createVault().accounts({
      lp: lp.publicKey,
      vault,
      globalState,
      vaultAllowlistEntry: L.findPda([L.VAULT_ALLOWLIST_SEED, lp.publicKey.toBuffer()]),
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [lp], lp);
  }
  const v = await program.account.vault.fetch(vault);
  if (BigInt(v.thresholdLamportsPerWsxmr.toString()) < 15_000_000_000n) {
    await rpc(`set_bootstrap_threshold`, program.methods.setThreshold(new BN("15000000000")).accounts({
      lp: lp.publicKey,
      vault,
    }), [lp], lp);
  }
  const free = BigInt(v.collateralAmount.toString()) - BigInt(v.lockedCollateral.toString());
  if (free < collateralToDeposit) {
    const need = collateralToDeposit - free + COLLATERAL_UNIT / 5n;
    const ata = collAta(lp.publicKey);
    const bal = BigInt((await getAccount(conn, ata, undefined, TOKEN_PROGRAM_ID)).amount.toString());
    if (bal < need) await mintCollateral(lp.publicKey, need - bal + COLLATERAL_UNIT / 2n);
    await rpc(`deposit_bootstrap_collateral`, program.methods.depositCollateral(new BN(need.toString())).accounts({
      kickerPendingReturns: null,
    programCollateralPool: null,
      lp: lp.publicKey,
      vault,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: ata,
      vaultCollateralEscrow: vaultEscrow,
      auction: null,
      bondEscrow: null,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }), [lp], lp);
  }
  return { vault, vaultEscrow };
}

async function openExternalPosition(user, lp, vault, vaultEscrow, shareTarget, evidence) {
  const poolBefore = await program.account.marketPool.fetch(marketPool);
  const totalShares = BigInt(poolBefore.totalShares.toString());
  const wsReserve = BigInt(poolBefore.wsxmrReserve.toString());
  if (totalShares === 0n || wsReserve === 0n) throw new Error("pool is empty");
  // Overshoot the integer share target slightly, then let exact proportional
  // collateral and floor rounding determine the final share count.
  const wsxmrAmount = ((shareTarget * 103n / 100n) * wsReserve + totalShares - 1n) / totalShares;
  const n = await nonce();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 24 * 3600);
  const rid = colpRequestId(user.publicKey, vault, wsxmrAmount, 1n, deadline, n);
  const reqPda = colpRequestOf(rid, user.publicKey);
  // position_nonce is u64::from_le_bytes(request_id[0..8]) on-chain (M4), not the
  // local random nonce that only feeds the request-id hash.
  const posNonce = rid.readBigUInt64LE(0);
  const posPda = colpPositionOf(vault, user.publicKey, posNonce);
  await rpc(`oracle_request_${n}`, program.methods.requestCoLp(
    new BN(wsxmrAmount.toString()), new BN("1"), new BN(deadline.toString()), Array.from(rid)
  ).accounts({
    user: user.publicKey,
    vault,
    globalState,
    marketPool,
    coLpRequest: reqPda,
    wsxmrMint,
    userWsxmrAta: wsAta(user.publicKey),
    colpRequestEscrow,
    marketCollateralVault,
    marketWsxmrVault,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [user]);
  const pool = await program.account.marketPool.fetch(marketPool);
  const exactColl = (wsxmrAmount * BigInt(pool.collateralReserve.toString()) + BigInt(pool.wsxmrReserve.toString()) - 1n) / BigInt(pool.wsxmrReserve.toString());
  await rpc(`oracle_fulfill_${n}`, program.methods.fulfillCoLp(new BN(exactColl.toString())).accounts({
    lp: lp.publicKey,
    vault,
    globalState,
    marketPool,
    coLpRequest: reqPda,
    coLpPosition: posPda,
    collateralMint,
    wsxmrMint,
    vaultCollateralEscrow: vaultEscrow,
    marketCollateralVault,
    marketWsxmrVault,
    colpRequestEscrow,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [lp]);
  const pos = await program.account.coLpPosition.fetch(posPda);
  evidence.positions.push({
    vault: vault.toBase58(),
    lp: lp.publicKey.toBase58(),
    user: user.publicKey.toBase58(),
    position: posPda.toBase58(),
    nonce: n.toString(),
    wsxmrAmount: wsxmrAmount.toString(),
    collateralAmount: exactColl.toString(),
    shares: pos.liquidity.toString(),
    oracleCredit: pos.oracleCredit.toString(),
  });
  return BigInt(pos.liquidity.toString());
}

async function main() {
  const user = L.keypairOrNew("smoke-user.json");
  const smokeLp = L.keypairOrNew("smoke-lp.json");
  const lp1 = L.keypairOrNew("oracle-lp-1.json");
  const lp2 = L.keypairOrNew("oracle-lp-2.json");
  const lps = [smokeLp, lp1, lp2];
  console.log("bootstrap user:", user.publicKey.toBase58());
  for (const lp of lps) console.log("bootstrap lp:", lp.publicKey.toBase58());

  await ensureSol(user, 0.02 * LAMPORTS_PER_SOL, 0.04 * LAMPORTS_PER_SOL);
  await createAtas(user.publicKey);
  for (const lp of lps) {
    await ensureSol(lp, 0.04 * LAMPORTS_PER_SOL, 0.08 * LAMPORTS_PER_SOL);
    await createAtas(lp.publicKey);
  }

  const pool0 = await program.account.marketPool.fetch(marketPool);
  const minLiquidity = BigInt(pool0.minLiquidity.toString());
  const targetTotal = (minLiquidity * 125n) / 100n; // 25% activation-floor buffer
  const cap = (minLiquidity * 5_000n) / 10_000n;
  const evidence = {
    startedAt: new Date().toISOString(),
    programId: L.PROGRAM_ID.toBase58(),
    targetTotalShares: targetTotal.toString(),
    positions: [],
  };

  // Ensure each vault has enough collateral for a large proportional position.
  const vaults = [];
  for (const lp of lps) {
    vaults.push({ lp, ...(await ensureVault(lp, 4n * COLLATERAL_UNIT)) });
  }

  let pool = await program.account.marketPool.fetch(marketPool);
  let total = BigInt(pool.totalShares.toString());
  let external = BigInt(pool.externalColpCredit.toString());
  console.log("initial shares:", total.toString(), "external credit:", external.toString());

  let round = 0;
  while (total < targetTotal && round < 12) {
    let progressed = false;
    for (const entry of vaults) {
      if (total >= targetTotal) break;
      const v = await program.account.vault.fetch(entry.vault);
      const existing = BigInt(v.coLpShares.toString());
      const room = cap > existing ? cap - existing : 0n;
      if (room < 1_000_000n) continue;
      const needed = targetTotal - total;
      const shareTarget = room < needed ? (room * 90n) / 100n : needed / 2n + 1n;
      if (shareTarget < 1_000_000n) continue;
      const added = await openExternalPosition(user, entry.lp, entry.vault, entry.vaultEscrow, shareTarget, evidence);
      total += added;
      external += added / 2n;
      progressed = true;
      console.log("shares now:", total.toString(), "target:", targetTotal.toString());
    }
    if (!progressed) break;
    round++;
  }

  pool = await program.account.marketPool.fetch(marketPool);
  evidence.final = {
    totalShares: pool.totalShares.toString(),
    externalColpCredit: pool.externalColpCredit.toString(),
    collateralReserve: pool.collateralReserve.toString(),
    wsxmrReserve: pool.wsxmrReserve.toString(),
    minLiquidity: pool.minLiquidity.toString(),
    meetsShareFloor: BigInt(pool.totalShares.toString()) >= BigInt(pool.minLiquidity.toString()),
    meetsExternalCredit: BigInt(pool.externalColpCredit.toString()) * 20n >= BigInt(pool.totalShares.toString()),
  };
  evidence.completedAt = new Date().toISOString();
  const out = path.join(L.KEY_DIR, "oracle-bootstrap-evidence.json");
  fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
  console.log("\nwrote", out);
  console.log(JSON.stringify(evidence.final, null, 2));
  if (!evidence.final.meetsShareFloor || !evidence.final.meetsExternalCredit)
    throw new Error("oracle bootstrap did not reach activation floors");
}

main().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
