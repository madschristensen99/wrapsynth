#!/usr/bin/env node
// devnet-seed.js — minimal first-seed for a FRESH devnet deployment.
// The oracle bootstrap assumes the pool already exists and users already hold
// wsXMR; on a fresh program neither is true. This script closes that gap.
//
// Structure forced by on-chain rules:
//   - fulfill_co_lp rejects an empty pool, so the first position is a small LP
//     direct-open (userOpenCoLp) that sets the bootstrap ratio;
//   - COLP_VAULT_SHARE_CAP_BPS caps every vault at 50% of the activation-floor
//     shares (40M shares ≈ a 0.049 wsXMR leg at ratio 6.5), so reaching the
//     5 SOL depth floor REQUIRES distribution across ~10 vaults — this is the
//     protocol's anti-circular-oracle design working as intended;
//   - positions stay open — this is soak liquidity, not a test teardown.
//
// The seed LP vault carries all the mint debt and only a tiny direct position;
// the debt-free distribution vaults carry the bulk of the proportional legs.
// Idempotent: safe to re-run after partial failure — completed steps skip.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { keccak_256 } = require("@noble/hashes/sha3");
const { Point } = require("@noble/ed25519");
const {
  PublicKey,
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
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getAccount,
} = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const L = require("./devnet-lib");

const cfg = JSON.parse(
  fs.readFileSync(path.join(L.KEY_DIR, "devnet-config.json"), "utf8")
);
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
const WSXMR_UNIT = 100_000_000n;
const COLLATERAL_UNIT = 1_000_000_000n; // 1 SOL in lamports (9-decimal WSOL)
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
const send = L.sendAndConfirm;

// ─── sizing ──────────────────────────────────────────────────────────────
// Ratio 6.5 SOL/wsXMR. Depth floor is 5 SOL total value; target ~5.4 (8% buffer).
// Pool wsXMR total ~0.415: 0.02 direct seed + 9 × 0.0438 user-requested.
const RATIO_NUM = BigInt(process.env.SEED_RATIO_NUM || "6500000000"); // lamports per 1 wsXMR
const DEPOSIT = BigInt(process.env.SEED_DEPOSIT_LAMPORTS || "10000000000"); // seed-vault backing deposit — floor-15: 0.55 wsXMR needs 8.25 SOL base + bond/coverage margin
const MINT_WS = BigInt(process.env.SEED_MINT_WSXMR_RAW || "55000000"); // default 0.55 wsXMR gross — backing 8.25 SOL at the 15 SOL floor
const DIRECT_WS = BigInt(process.env.SEED_DIRECT_WSXMR_RAW || "2000000"); // default 0.02 wsXMR direct seed leg (stays under share cap)
const N_DIST_VAULTS = Number(process.env.SEED_DIST_VAULTS || "9");
const DIST_POS_WS = BigInt(process.env.SEED_DIST_POS_WSXMR_RAW || "4380000"); // default 0.0438 wsXMR per distribution position (~35M shares < 40M cap)
const USER_TRANSFER_WS = BigInt(process.env.SEED_USER_TRANSFER_WSXMR_RAW || "42000000"); // default 0.42 wsXMR LP -> user (covers 9 × 0.0438 + dust)
const directCollateral = (DIRECT_WS * RATIO_NUM + WSXMR_UNIT - 1n) / WSXMR_UNIT;

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leScalar = (s) => {
  let x = 0n;
  for (let i = 0; i < 32; i++) x |= BigInt(s[i]) << BigInt(i * 8);
  return x % ED25519_L;
};
const pubKeyOf = (s) => Buffer.from(Point.BASE.multiply(leScalar(s)).toRawBytes());
const commitmentOf = (s) => Buffer.from(keccak_256(pubKeyOf(s)));
function makeSecret() {
  const secret = crypto.randomBytes(32);
  secret[31] &= 0x0f;
  return { secret, commitment: commitmentOf(secret), pubKey: pubKeyOf(secret) };
}
const le64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const le64i = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(v));
  return b;
};
const mintRequestId = (initiator, vault, xmrAmt, commitment, nonce) =>
  Buffer.from(
    keccak_256(
      Buffer.concat([
        initiator.toBuffer(),
        vault.toBuffer(),
        le64(xmrAmt),
        commitment,
        le64(nonce),
      ])
    )
  );
const colpRequestId = (user, vault, wsxmr, minColl, deadline, nonce) =>
  Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmr),
        le64(minColl),
        le64i(deadline),
        le64(nonce),
      ])
    )
  );

const wsAta = (owner) =>
  getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const collAta = (owner) =>
  getAssociatedTokenAddressSync(collateralMint, owner, true, TOKEN_PROGRAM_ID);
const vaultOf = (owner) => L.findPda([L.VAULT_SEED, owner.toBuffer()]);
const vaultEscrowOf = (vault) => L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
const pendingOf = (owner) => L.findPda([L.PENDING_RETURNS_SEED, owner.toBuffer()]);
const colpPositionOf = (vault, user, nonce) =>
  L.findPda([L.CO_LP_POSITION_SEED, vault.toBuffer(), user.toBuffer(), le64(nonce)]);
const colpRequestOf = (id, owner) => L.findPda([L.CO_LP_REQUEST_SEED, owner.toBuffer(), id]);

const evidence = { startedAt: new Date().toISOString(), transactions: {}, positions: [], notes: [] };
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, [payer, ...signers]);
  evidence.transactions[name] = sig;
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
      tx.add(
        createAssociatedTokenAccountInstruction(
          admin.publicKey, ata, owner, mint, tp, ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );
  }
  if (tx.instructions.length) await send(tx, [admin]);
}
async function ensureSol(kp, minLamports, fundLamports) {
  const bal = await conn.getBalance(kp.publicKey);
  if (bal < minLamports) {
    await send(
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: admin.publicKey,
          toPubkey: kp.publicKey,
          lamports: fundLamports,
        })
      ),
      [admin]
    );
  }
}
async function nonce() {
  return (
    L.newRequestNonce()
  );
}
const wsBalance = async (owner) =>
  BigInt(
    (await getAccount(conn, wsAta(owner), undefined, TOKEN_2022_PROGRAM_ID)).amount.toString()
  );

async function runMintSelf(vault, lp, wsxmrAmount) {
  const n = await nonce();
  const sec = makeSecret();
  const lpSec = makeSecret();
  const xmrAmount = wsxmrAmount * 10_000n;
  const id = mintRequestId(lp.publicKey, vault, xmrAmount, sec.commitment, n);
  const req = L.findPda([L.MINT_REQUEST_SEED, lp.publicKey.toBuffer(), id]);
  await rpc(
    "mint_initiate",
    program.methods
      .initiateMint(
        new BN(xmrAmount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(id),
        1000,
        new BN('18446744073709551615')
      )
      .accounts({
        initiator: lp.publicKey,
        recipient: lp.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: L.findPda([L.SOL_ESCROW_SEED]),
        initiatorPendingReturns: pendingOf(lp.publicKey),
        systemProgram: SystemProgram.programId,
      }),
    [lp]
  );
  await rpc(
    "mint_provide_lp_key",
    program.methods
      .provideLpKey(
        Array.from(lpSec.pubKey),
        Array.from(lpSec.pubKey),
        Array.from(lpSec.commitment)
      )
      .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }),
    [lp]
  );
  await rpc(
    "mint_set_ready",
    program.methods.setMintReady().accounts({
      lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req,
    }),
    [lp]
  );
  await rpc(
    "mint_reveal_secret",
    program.methods
      .revealSecret(Array.from(sec.secret))
      .accounts({ caller: lp.publicKey, mintRequest: req }),
    [lp]
  );
  await rpc(
    "mint_finalize",
    program.methods.finalizeMint().accounts({
      caller: lp.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
      wsxmrMint,
      recipientWsxmrAta: wsAta(lp.publicKey),
      lpWsxmrAta: wsAta(lp.publicKey),
      pendingReturns: pendingOf(lp.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrowOf(vault),
      collateralEscrow: new PublicKey(cfg.programCollateralVault),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }),
    [lp]
  );
}

async function ensureVaultSeeded(lp, depositAmount, isSeedVault) {
  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  if (!(await conn.getAccountInfo(vault))) {
    await L.ensureVaultAllowlist(program, admin, lp.publicKey);
    await rpc(
      `create_vault_${lp.publicKey.toBase58().slice(0, 4)}`,
      program.methods.createVault().accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        vaultAllowlistEntry: L.findPda([L.VAULT_ALLOWLIST_SEED, lp.publicKey.toBuffer()]),
        collateralMint,
        vaultCollateralEscrow: vaultEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [lp],
      lp
    );
  }
  if (isSeedVault) {
    const vv = await program.account.vault.fetch(vault);
    if (BigInt(vv.thresholdLamportsPerWsxmr.toString()) < 15_000_000_000n) {
      await rpc(
        "set_threshold",
        program.methods.setThreshold(new BN("15000000000")).accounts({ lp: lp.publicKey, vault }),
        [lp],
        lp
      );
    }
    if (vv.mintFeeBps !== 100 || vv.burnRewardBps !== 50) {
      await rpc(
        "set_vault_market_metrics",
        program.methods.setVaultMarketMetrics(100, 50).accounts({ lp: lp.publicKey, vault }),
        [lp],
        lp
      );
    }
  }
  const v = await program.account.vault.fetch(vault);
  const free = BigInt(v.collateralAmount.toString());
  if (free < depositAmount) {
    const need = depositAmount - free;
    const ata = collAta(lp.publicKey);
    const ataInfo = await conn.getAccountInfo(ata);
    const bal = ataInfo
      ? BigInt((await getAccount(conn, ata, undefined, TOKEN_PROGRAM_ID)).amount.toString())
      : 0n;
    if (bal < need) {
      await send(
        new Transaction().add(...L.wrapFundingIxs(admin.publicKey, lp.publicKey, need - bal)),
        [admin]
      );
    }
    await rpc(
      `deposit_collateral_${lp.publicKey.toBase58().slice(0, 4)}`,
      program.methods.depositCollateral(new BN(need.toString())).accounts({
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
      }),
      [lp],
      lp
    );
  }
  return { vault, vaultEscrow };
}

async function openUserPosition(user, lp, vault, vaultEscrow, wsxmrAmount, tag) {
  const n = await nonce();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 24 * 3600);
  const rid = colpRequestId(user.publicKey, vault, wsxmrAmount, 1n, deadline, n);
  const reqPda = colpRequestOf(rid, user.publicKey);
  // position_nonce is u64::from_le_bytes(request_id[0..8]) on-chain (M4), not the
  // local random nonce that only feeds the request-id hash.
  const posNonce = rid.readBigUInt64LE(0);
  const posPda = colpPositionOf(vault, user.publicKey, posNonce);
  if (await conn.getAccountInfo(posPda)) {
    console.log(`[skip] position ${tag} already exists`);
    return 0n;
  }
  await rpc(
    `colp_request_${tag}`,
    program.methods
      .requestCoLp(new BN(wsxmrAmount.toString()), new BN("1"), new BN(deadline.toString()), Array.from(rid))
      .accounts({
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
      }),
    [user]
  );
  const pool = await program.account.marketPool.fetch(marketPool);
  const exactColl =
    (wsxmrAmount * BigInt(pool.collateralReserve.toString()) +
      BigInt(pool.wsxmrReserve.toString()) -
      1n) /
    BigInt(pool.wsxmrReserve.toString());
  await rpc(
    `colp_fulfill_${tag}`,
    program.methods.fulfillCoLp(new BN(exactColl.toString())).accounts({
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
    }),
    [lp]
  );
  const pos = await program.account.coLpPosition.fetch(posPda);
  evidence.positions.push({
    tag,
    vault: vault.toBase58(),
    position: posPda.toBase58(),
    wsxmrAmount: wsxmrAmount.toString(),
    collateralAmount: exactColl.toString(),
    shares: pos.liquidity.toString(),
    oracleCredit: pos.oracle_credit ? pos.oracle_credit.toString() : undefined,
  });
  return BigInt(pos.liquidity.toString());
}

async function main() {
  const seedLp = process.env.SEED_LP_KEYPAIR
    ? L.loadKeypair(path.resolve(process.env.SEED_LP_KEYPAIR))
    : L.keypairOrNew("oracle-lp-1.json");
  const user = L.keypairOrNew("smoke-user.json");
  console.log("seed lp:", seedLp.publicKey.toBase58());
  console.log("seed user:", user.publicKey.toBase58());
  const adminBal = await conn.getBalance(admin.publicKey);
  console.log("admin balance:", (adminBal / 1e9).toFixed(3), "SOL");

  // ── phase 1: seed vault + mint (idempotent) ────────────────────────────
  for (const kp of [seedLp, user]) {
    await ensureSol(kp, 0.05 * LAMPORTS_PER_SOL, 0.08 * LAMPORTS_PER_SOL);
    await createAtas(kp.publicKey);
    if (!(await conn.getAccountInfo(pendingOf(kp.publicKey)))) {
      await rpc(
        `init_pending_${kp === seedLp ? "lp" : "user"}`,
        program.methods.initializePendingReturns().accounts({
          owner: kp.publicKey,
          pendingReturns: pendingOf(kp.publicKey),
          systemProgram: SystemProgram.programId,
        }),
        [kp],
        kp
      );
    }
  }
  // Only fund the seed vault on first run — after backing withdrawal for
  // distribution funding, re-depositing would defeat the rescue.
  const seedVaultPda = vaultOf(seedLp.publicKey);
  let seedNeedsFunding = true;
  if (process.env.SEED_FORCE_FUND === "1") {
    // Explicit operator override: top up toward DEPOSIT even on a rerun.
    // Safe only when no distribution withdrawal has happened yet.
  } else
  if (await conn.getAccountInfo(seedVaultPda)) {
    const sv = await program.account.vault.fetch(seedVaultPda);
    if (
      BigInt(sv.collateralAmount.toString()) + BigInt(sv.deployedCollateral.toString()) >
      COLLATERAL_UNIT
    ) {
      seedNeedsFunding = false;
    }
  }
  const { vault: seedVault, vaultEscrow: seedVaultEscrow } = await ensureVaultSeeded(
    seedLp,
    seedNeedsFunding ? DEPOSIT : 0n,
    true
  );

  const svNow = await program.account.vault.fetch(seedVault);
  const alreadyMinted = BigInt(svNow.normalizedDebt.toString()) > 0n;
  const lpWs = await wsBalance(seedLp.publicKey);
  const userWs0 = await wsBalance(user.publicKey);
  const forceMint = process.env.SEED_FORCE_MINT === "1";
  if ((forceMint || !alreadyMinted) && lpWs + userWs0 < MINT_WS - 2_000_000n) {
    console.log("minting", MINT_WS.toString(), "raw wsXMR to seed lp...");
    await runMintSelf(seedVault, seedLp, MINT_WS);
  } else {
    console.log("[skip] mint already done (lp+user hold enough wsXMR)");
  }

  // Fund the user with the wsXMR for the distribution positions. Only top up
  // when the user can't cover even one position — positions consume balance
  // incrementally and a re-run must not demand more than the LP holds.
  const userWs = await wsBalance(user.publicKey);
  if (userWs < DIST_POS_WS) {
    const lpBal = await wsBalance(seedLp.publicKey);
    const need = (USER_TRANSFER_WS - userWs) < lpBal ? (USER_TRANSFER_WS - userWs) : lpBal - DIRECT_WS;
    if (need > 0n) {
      const tx = new Transaction().add(
        createTransferInstruction(
          wsAta(seedLp.publicKey), wsAta(user.publicKey), seedLp.publicKey, need, [], TOKEN_2022_PROGRAM_ID
        )
      );
      evidence.transactions.transfer_wsxmr_to_user = await send(tx, [seedLp]);
      console.log("[tx] transfer_wsxmr_to_user:", evidence.transactions.transfer_wsxmr_to_user);
    }
  }

  // ── phase 2: tiny direct seed on the empty pool (sets the ratio) ───────
  const poolState = await program.account.marketPool.fetch(marketPool);
  if (BigInt(poolState.totalShares.toString()) === 0n) {
    const directNonce = await nonce();
    await rpc(
      "colp_direct_open",
      program.methods
        .userOpenCoLp(
          new BN(DIRECT_WS.toString()),
          new BN(directCollateral.toString()),
          new BN(directNonce.toString())
        )
        .accounts({
          lp: seedLp.publicKey,
          vault: seedVault,
          globalState,
          marketPool,
          coLpPosition: colpPositionOf(seedVault, seedLp.publicKey, directNonce),
          collateralMint,
          wsxmrMint,
          vaultCollateralEscrow: seedVaultEscrow,
          marketCollateralVault,
          marketWsxmrVault,
          lpWsxmrAta: wsAta(seedLp.publicKey),
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
      [seedLp]
    );
  } else {
    console.log("[skip] pool already has liquidity");
  }

  // ── phase 3: distributed user-requested positions ──────────────────────
  // Depth floor forces ~10 vaults at the 40M-share concentration cap. Each
  // debt-free vault carries one proportional position. Collateral per position
  // is exact-proportional; wrap-fund each vault for slightly more than the
  // expected leg.
  const poolForSize = await program.account.marketPool.fetch(marketPool);
  const cr0 = BigInt(poolForSize.collateralReserve.toString());
  const wr0 = BigInt(poolForSize.wsxmrReserve.toString());
  const expectCollPerPos = wr0 > 0n ? (DIST_POS_WS * cr0) / wr0 + COLLATERAL_UNIT / 20n : 0n;
  console.log("expected collateral per distribution position:", (Number(expectCollPerPos) / 1e9).toFixed(4), "SOL");

  for (let i = 0; i < N_DIST_VAULTS; i++) {
    const lp = L.keypairOrNew(`dist-lp-${i + 1}.json`);
    console.log(`dist vault ${i + 1}/${N_DIST_VAULTS}:`, lp.publicKey.toBase58());
    await ensureSol(lp, 0.03 * LAMPORTS_PER_SOL, 0.05 * LAMPORTS_PER_SOL);
    await createAtas(lp.publicKey);
    const existingVault = vaultOf(lp.publicKey);
    if (await conn.getAccountInfo(existingVault)) {
      const vv = await program.account.vault.fetch(existingVault);
      if (BigInt(vv.coLpShares.toString()) > 0n) {
        console.log(`[skip] dist${i + 1} already holds pool shares`);
        continue;
      }
    }
    const { vault, vaultEscrow } = await ensureVaultSeeded(lp, expectCollPerPos + COLLATERAL_UNIT / 50n, false);
    // Fresh-pool constraint: user request/fulfill entries are rejected until the
    // short TWAP window fully elapses (co_lp.rs require_colp_spot_twap_band —
    // immature history fails closed for third-party requests). LP direct opens
    // use the lax bootstrap gate, so distribution vaults self-open here; the
    // oracle-credit-carrying user positions can be added later once the pool is
    // mature (they are unnecessary in the static bootstrap-cap launch mode).
    // Each dist LP therefore needs its own wsXMR leg — top up from the user
    // stockpile first, then the seed LP remainder.
    const lpWsBal = await wsBalance(lp.publicKey);
    if (lpWsBal < DIST_POS_WS) {
      let needWs = DIST_POS_WS - lpWsBal;
      for (const src of [user, seedLp]) {
        if (needWs <= 0n) break;
        const srcBal = await wsBalance(src.publicKey);
        const amt = srcBal < needWs ? srcBal : needWs;
        if (amt <= 0n) continue;
        const tx = new Transaction().add(
          createTransferInstruction(
            wsAta(src.publicKey), wsAta(lp.publicKey), src.publicKey, amt, [], TOKEN_2022_PROGRAM_ID
          )
        );
        await send(tx, [src]);
        needWs -= amt;
      }
    }
    // Exact proportional collateral must be recomputed per iteration: rounding
    // shifts the ratio slightly with every open.
    const poolNow = await program.account.marketPool.fetch(marketPool);
    const crN = BigInt(poolNow.collateralReserve.toString());
    const wrN = BigInt(poolNow.wsxmrReserve.toString());
    const exactCollN = (DIST_POS_WS * crN + wrN - 1n) / wrN;
    const posNonceDirect = await nonce();
    const posPdaDirect = colpPositionOf(vault, lp.publicKey, posNonceDirect);
    if (await conn.getAccountInfo(posPdaDirect)) {
      console.log(`[skip] dist${i + 1} position exists`);
      continue;
    }
    await rpc(
      `colp_direct_dist${i + 1}`,
      program.methods
        .userOpenCoLp(
          new BN(DIST_POS_WS.toString()),
          new BN(exactCollN.toString()),
          new BN(posNonceDirect.toString())
        )
        .accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          coLpPosition: posPdaDirect,
          collateralMint,
          wsxmrMint,
          vaultCollateralEscrow: vaultEscrow,
          marketCollateralVault,
          marketWsxmrVault,
          lpWsxmrAta: wsAta(lp.publicKey),
          collateralTokenProgram: TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        }),
      [lp]
    );
    evidence.positions.push({
      tag: `dist${i + 1}`,
      vault: vault.toBase58(),
      wsxmrAmount: DIST_POS_WS.toString(),
      collateralAmount: exactCollN.toString(),
      direct: true,
    });
  }

  // ── phase 4: verify floors ─────────────────────────────────────────────
  const pool = await program.account.marketPool.fetch(marketPool);
  const cr = BigInt(pool.collateralReserve.toString());
  const wr = BigInt(pool.wsxmrReserve.toString());
  const depthValue = cr + (wr * RATIO_NUM) / WSXMR_UNIT;
  const finalVault = await program.account.vault.fetch(seedVault);
  evidence.final = {
    seedVault: seedVault.toBase58(),
    collateralReserve: cr.toString(),
    wsxmrReserve: wr.toString(),
    totalShares: pool.totalShares.toString(),
    externalColpCredit: pool.externalColpCredit.toString(),
    depthValueApprox: depthValue.toString(),
    meetsDepthFloor: depthValue >= BigInt(pool.minDepthValue.toString()),
    meetsShareFloor: BigInt(pool.totalShares.toString()) >= BigInt(pool.minLiquidity.toString()),
    meetsExternalCredit:
      BigInt(pool.externalColpCredit.toString()) * 20n >= BigInt(pool.totalShares.toString()),
    vaultCollateral: finalVault.collateralAmount.toString(),
    vaultDeployed: finalVault.deployedCollateral.toString(),
    vaultDebt: finalVault.normalizedDebt.toString(),
  };
  evidence.completedAt = new Date().toISOString();
  // Publish the seed LP/vault through the cluster config so the frontend
  // manifest remains useful without getProgramAccounts vault discovery.
  cfg.lpAddress = seedLp.publicKey.toBase58();
  cfg.vaults = [...new Set([seedVault.toBase58(), ...(cfg.vaults || [])])];
  fs.writeFileSync(path.join(L.KEY_DIR, "devnet-config.json"), JSON.stringify(cfg, null, 2));
  const out = path.join(L.KEY_DIR, "devnet-seed-evidence.json");
  fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
  console.log("\nwrote", out);
  console.log(JSON.stringify(evidence.final, null, 2));
  const requireFloors = process.env.SEED_REQUIRE_FLOORS !== "0";
  if (requireFloors && (!evidence.final.meetsDepthFloor || !evidence.final.meetsShareFloor || !evidence.final.meetsExternalCredit)) {
    throw new Error("seed did not reach oracle floors — check sizing");
  }
  if (requireFloors) {
    console.log("\nseed complete — oracle accumulation clock is now running (24h longest window)");
  } else {
    console.log("\nminimal seed complete — oracle floors intentionally not required (static/oracle-off launch config)");
  }
}

main().catch((e) => {
  console.error("\nFAILED:", e);
  process.exit(1);
});
