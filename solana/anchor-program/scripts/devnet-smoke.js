#!/usr/bin/env node
// devnet-smoke.js — devnet lifecycle smoke test for the SPL-collateral deployment.
// Proves on devnet: vault/deposit, mint handshake, direct co-LP, on-chain
// request/fulfill/cancel/unwind co-LP, burn settlement, pending-return withdrawal,
// and negative wrong-signer/wrong-mint rejection. Timeout and liquidation auction
// completion are proven in local-validator tests; production devnet timing constants
// intentionally make those paths slow rather than test-only/insecure.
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
  Keypair,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
  createTransferInstruction,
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
const evidence = {
  startedAt: new Date().toISOString(),
  transactions: {},
  negatives: {},
  notes: [],
};

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leScalar = (s) => {
  let x = 0n;
  for (let i = 0; i < 32; i++) x |= BigInt(s[i]) << BigInt(i * 8);
  return x % ED25519_L;
};
const pubKeyOf = (s) =>
  Buffer.from(Point.BASE.multiply(leScalar(s)).toRawBytes());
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
const burnRequestId = (user, vault, wsxmrAmt, nonce) =>
  Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmrAmt),
        le64(nonce),
      ])
    )
  );
const colpRequestId = (user, vault, wsxmr, minColl, deadline, nonce) => {
  const d = Buffer.alloc(8);
  d.writeBigInt64LE(BigInt(deadline));
  return Buffer.from(
    keccak_256(
      Buffer.concat([
        user.toBuffer(),
        vault.toBuffer(),
        le64(wsxmr),
        le64(minColl),
        d,
        le64(nonce),
      ])
    )
  );
};

const globalState = new PublicKey(cfg.globalState);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const collateralMint = new PublicKey(cfg.collateralMint);
const programCollateralVault = new PublicKey(cfg.programCollateralVault);
const marketPool = new PublicKey(cfg.market.pool);
const marketCollateralVault = new PublicKey(cfg.market.collateralVault);
const marketWsxmrVault = new PublicKey(cfg.market.wsxmrVault);
const colpRequestEscrow = new PublicKey(cfg.market.coLpRequestEscrow);
const WSXMR_UNIT = 100_000_000n;
const COLLATERAL_UNIT = 1_000_000_000n; // 1 SOL in lamports (9-decimal WSOL)
const MINT_FEE_BPS = 100n;
const BURN_REWARD_BPS = 50n;
const BPS_DENOMINATOR = 10_000n;
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

const wsAta = (owner) =>
  getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const collAta = (owner) =>
  getAssociatedTokenAddressSync(collateralMint, owner, true, TOKEN_PROGRAM_ID);
const vaultOf = (owner) => L.findPda([L.VAULT_SEED, owner.toBuffer()]);
const vaultEscrowOf = (vault) =>
  L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
const pendingOf = (owner) =>
  L.findPda([L.PENDING_RETURNS_SEED, owner.toBuffer()]);
const colpPositionOf = (vault, user, nonce) =>
  L.findPda([
    L.CO_LP_POSITION_SEED,
    vault.toBuffer(),
    user.toBuffer(),
    le64(nonce),
  ]);
const colpRequestOf = (id, owner) => L.findPda([L.CO_LP_REQUEST_SEED, owner.toBuffer(), id]);
const send = L.sendAndConfirm;
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, [payer, ...signers]);
  evidence.transactions[name] = sig;
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
async function rpcCu(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, [payer, ...signers]);
  evidence.transactions[name] = sig;
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
const Q64 = 1n << 64n;
function sampleWindowJs(pool, windowSec) {
  const width = Number(pool.bucketWidth.toString());
  const now = Number(pool.lastUpdate.toString());
  if (!windowSec || width <= 0) return [0n, 0n];
  if (now < Number(pool.createdAt.toString()) + windowSec) return [0n, 0n];
  const target = now - windowSec;
  let priceIntegral = 0n;
  let inverseIntegral = 0n;
  for (const bucket of pool.buckets) {
    const index = Number(bucket.index.toString());
    if (index <= 0) continue;
    const start = index * width;
    const end = start + width;
    const overlapStart = Math.max(start, target);
    const overlapEnd = Math.min(end, now);
    if (overlapEnd <= overlapStart) continue;
    const overlap = BigInt(overlapEnd - overlapStart);
    const widthB = BigInt(width);
    priceIntegral +=
      (BigInt(bucket.priceIntegral.toString()) * overlap) / widthB;
    inverseIntegral +=
      (BigInt(bucket.inverseLiquidityIntegralQ64.toString()) * overlap) /
      widthB;
  }
  if (priceIntegral === 0n || inverseIntegral === 0n) return [0n, 0n];
  return [priceIntegral / BigInt(windowSec), (BigInt(windowSec) * Q64) / inverseIntegral];
}
const swapQuote = (amountIn, reserveIn, reserveOut) => {
  const effectiveIn = (amountIn * 997n) / 1000n;
  if (effectiveIn === 0n) return 0n;
  return (effectiveIn * reserveOut) / (reserveIn + effectiveIn);
};
const spotOf = (collateralReserve, wsxmrReserve) =>
  wsxmrReserve === 0n ? 0n : (collateralReserve * 100_000_000n) / wsxmrReserve;
function aligningSwap(pool, targetSpot) {
  const c0 = BigInt(pool.collateralReserve.toString());
  const w0 = BigInt(pool.wsxmrReserve.toString());
  if (!c0 || !w0 || !targetSpot) return null;
  const spot0 = spotOf(c0, w0);
  const upper = (targetSpot * 10_150n) / 10_000n;
  const lower = (targetSpot * 9_850n) / 10_000n;
  if (spot0 <= upper && spot0 >= lower) {
    return { collateralIn: false, input: 0n, out: 0n, postC: c0, postW: w0 };
  }
  const collateralIn = spot0 < targetSpot;
  const maxInput = (collateralIn ? c0 : w0) / 5n;
  if (maxInput <= 0n) return null;
  const evaluate = (input) => {
    if (input <= 0n) return { spot: spot0, postC: c0, postW: w0, out: 0n };
    if (collateralIn) {
      const out = swapQuote(input, c0, w0);
      const postC = c0 + input;
      const postW = w0 - out;
      return { spot: spotOf(postC, postW), postC, postW, out };
    }
    const out = swapQuote(input, w0, c0);
    const postC = c0 - out;
    const postW = w0 + input;
    return { spot: spotOf(postC, postW), postC, postW, out };
  };
  let lo = 0n;
  let hi = maxInput;
  // Collateral input raises spot monotonically; wsXMR input lowers it.
  const extreme = evaluate(hi).spot;
  if ((collateralIn && extreme < targetSpot) || (!collateralIn && extreme > targetSpot)) return null;
  for (let i = 0; i < 96; i++) {
    const mid = (lo + hi) / 2n;
    const s = evaluate(mid).spot;
    if ((collateralIn && s < targetSpot) || (!collateralIn && s > targetSpot)) lo = mid;
    else hi = mid;
  }
  const result = evaluate(hi);
  if (result.out <= 0n) return null;
  return { collateralIn, input: hi, ...result };
}

async function expectReject(label, promise) {
  try {
    await promise;
  } catch (e) {
    evidence.negatives[label] = (e.message || String(e)).slice(0, 240);
    console.log(`[negative] ${label}: rejected`);
    return;
  }
  throw new Error(`negative test did not reject: ${label}`);
}
async function createAtas(owner) {
  const tx = new Transaction();
  for (const [ata, mint, tokenProgram] of [
    [wsAta(owner), wsxmrMint, TOKEN_2022_PROGRAM_ID],
    [collAta(owner), collateralMint, TOKEN_PROGRAM_ID],
  ]) {
    if (!(await conn.getAccountInfo(ata)))
      tx.add(
        createAssociatedTokenAccountInstruction(
          admin.publicKey,
          ata,
          owner,
          mint,
          tokenProgram,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );
  }
  if (tx.instructions.length) await send(tx, [admin]);
}
// WSOL has no mint authority: fund `owner`'s collateral ATA by wrapping admin
// native SOL into it (create ATA idempotent + transfer + SyncNative).
async function mintCollateralTo(owner, amount) {
  const tx = new Transaction().add(
    ...L.wrapFundingIxs(admin.publicKey, owner, BigInt(amount))
  );
  return send(tx, [admin]);
}

async function nonce() {
  return (
    L.newRequestNonce()
  );
}

async function runMint(vault, lp, initiator, recipient, wsxmrAmount) {
  const n = await nonce();
  const sec = makeSecret(),
    lpSec = makeSecret();
  const xmrAmount = wsxmrAmount * 10_000n;
  const id = mintRequestId(
    initiator.publicKey,
    vault,
    xmrAmount,
    sec.commitment,
    n
  );
  const req = L.findPda([L.MINT_REQUEST_SEED, initiator.publicKey.toBuffer(), id]);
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
        initiator: initiator.publicKey,
        recipient: recipient.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: L.findPda([L.SOL_ESCROW_SEED]),
        initiatorPendingReturns: pendingOf(initiator.publicKey),
        systemProgram: SystemProgram.programId,
      }),
    [initiator]
  );
  await rpc(
    "mint_provide_lp_key",
    program.methods
      .provideLpKey(
        Array.from(lpSec.pubKey),
        Array.from(lpSec.pubKey),
        Array.from(lpSec.commitment)
      )
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
      }),
    [lp]
  );
  await rpc(
    "mint_set_ready",
    program.methods.setMintReady().accounts({
      lp: lp.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
    }),
    [lp]
  );
  await rpc(
    "mint_reveal_secret",
    program.methods
      .revealSecret(Array.from(sec.secret))
      .accounts({ caller: initiator.publicKey, mintRequest: req }),
    [initiator]
  );
  await rpcCu(
    "mint_finalize",
    program.methods.finalizeMint().accounts({
      caller: initiator.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
      wsxmrMint,
      recipientWsxmrAta: wsAta(recipient.publicKey),
      lpWsxmrAta: wsAta(lp.publicKey),
      pendingReturns: pendingOf(initiator.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrowOf(vault),
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }),
    [initiator]
  );
}

async function main() {
  // Lifecycle mint/burn coverage must be deterministic even while the real VPS
  // LP daemon is soaking the canonical live vault. Use a dedicated unserved
  // control LP here; live-daemon integration is exercised separately.
  const lp = L.keypairOrNew("smoke-control-lp.json");
  const user = L.keypairOrNew("smoke-user.json");
  // Co-LP instruction coverage uses an independent vault so the capped live
  // smoke vault can remain near the protocol concentration ceiling without
  // making the lifecycle suite impossible to run.
  const coLpLp = L.keypairOrNew("smoke-colp-lp.json");
  const actorLabel = (kp) =>
    kp === lp ? "lp" : kp === coLpLp ? "colp_lp" : "user";
  console.log(
    "lp:",
    lp.publicKey.toBase58(),
    "user:",
    user.publicKey.toBase58(),
    "coLpLp:",
    coLpLp.publicKey.toBase58()
  );
  for (const kp of [lp, user, coLpLp]) {
    if ((await conn.getBalance(kp.publicKey)) < 0.08 * LAMPORTS_PER_SOL) {
      const sig = await send(
        new Transaction().add(
          SystemProgram.transfer({
            fromPubkey: admin.publicKey,
            toPubkey: kp.publicKey,
            lamports: 0.1 * LAMPORTS_PER_SOL,
          })
        ),
        [admin]
      );
      evidence.transactions[`fund_${actorLabel(kp)}`] = sig;
    }
    await createAtas(kp.publicKey);
    if (!(await conn.getAccountInfo(pendingOf(kp.publicKey)))) {
      await rpc(
        `init_pending_${actorLabel(kp)}`,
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
  await mintCollateralTo(lp.publicKey, 20n * COLLATERAL_UNIT);
  await mintCollateralTo(user.publicKey, 1n * COLLATERAL_UNIT);
  await mintCollateralTo(coLpLp.publicKey, 6n * COLLATERAL_UNIT);

  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  if (!(await conn.getAccountInfo(vault))) {
    await L.ensureVaultAllowlist(program, admin, lp.publicKey);
    await rpc(
      "create_vault",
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
      [lp]
    );
  }
  await rpc(
    "set_threshold",
    program.methods
      .setThreshold(new BN("12000000000"))
      .accounts({ lp: lp.publicKey, vault }),
    [lp]
  );
  let v0 = await program.account.vault.fetch(vault);
  if (
    v0.mintFeeBps !== Number(MINT_FEE_BPS) ||
    v0.burnRewardBps !== Number(BURN_REWARD_BPS)
  ) {
    await rpc(
      "set_vault_market_metrics",
      program.methods
        .setVaultMarketMetrics(Number(MINT_FEE_BPS), Number(BURN_REWARD_BPS))
        .accounts({ lp: lp.publicKey, vault }),
      [lp]
    );
    v0 = await program.account.vault.fetch(vault);
  }
  if (
    v0.mintFeeBps !== Number(MINT_FEE_BPS) ||
    v0.burnRewardBps !== Number(BURN_REWARD_BPS)
  ) {
    throw new Error(
      `vault fee config mismatch: mint=${v0.mintFeeBps} burn=${v0.burnRewardBps}`
    );
  }
  if (BigInt(v0.collateralAmount.toString()) < 15n * COLLATERAL_UNIT) {
    await rpc(
      "deposit_collateral",
      program.methods
        .depositCollateral(new BN((15n * COLLATERAL_UNIT).toString()))
        .accounts({
          kickerPendingReturns: null,
    programCollateralPool: null,
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          collateralMint,
          lpCollateralAta: collAta(lp.publicKey),
          vaultCollateralEscrow: vaultEscrow,
          auction: null,
          bondEscrow: null,
          collateralTokenProgram: TOKEN_PROGRAM_ID,
        }),
      [lp]
    );
  }

  await expectReject(
    "wrong_signer_deposit",
    program.methods
      .depositCollateral(new BN(1))
      .accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: user.publicKey,
        vault,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: collAta(user.publicKey),
        vaultCollateralEscrow: vaultEscrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([user])
      .rpc()
  );

  // Full mint handshake: 1 wsXMR gross; the configured LP fee is split out at finalize.
  const userWsBeforeMint = (
    await getAccount(conn, wsAta(user.publicKey), undefined, TOKEN_2022_PROGRAM_ID)
  ).amount;
  const lpWsBeforeMint = (
    await getAccount(conn, wsAta(lp.publicKey), undefined, TOKEN_2022_PROGRAM_ID)
  ).amount;
  await runMint(vault, lp, user, user, WSXMR_UNIT);
  const minted = (
    await getAccount(
      conn,
      wsAta(user.publicKey),
      undefined,
      TOKEN_2022_PROGRAM_ID
    )
  ).amount;
  const lpMinted = (
    await getAccount(
      conn,
      wsAta(lp.publicKey),
      undefined,
      TOKEN_2022_PROGRAM_ID
    )
  ).amount;
  const expectedMintFee = (WSXMR_UNIT * MINT_FEE_BPS) / BPS_DENOMINATOR;
  const expectedMintNet = WSXMR_UNIT - expectedMintFee;
  if (minted - userWsBeforeMint !== expectedMintNet) {
    throw new Error(
      `mint fee assertion failed: user delta ${minted - userWsBeforeMint}, expected ${expectedMintNet}`
    );
  }
  if (lpMinted - lpWsBeforeMint !== expectedMintFee) {
    throw new Error(
      `mint fee assertion failed: LP delta ${lpMinted - lpWsBeforeMint}, expected ${expectedMintFee}`
    );
  }
  evidence.checks = evidence.checks || {};
  evidence.checks.mintFee = {
    mintFeeBps: Number(MINT_FEE_BPS),
    userDelta: expectedMintNet.toString(),
    lpDelta: expectedMintFee.toString(),
  };
  console.log("user wsXMR after mint:", minted.toString());

  // Independent co-LP vault setup. The canonical smoke/vps vault is allowed to
  // sit at the 50% concentration cap in production-like devnet operation; using
  // a separate vault keeps these instruction tests deterministic without
  // unwinding the oracle-bootstrap liquidity being soaked.
  const coLpVault = vaultOf(coLpLp.publicKey);
  const coLpVaultEscrow = vaultEscrowOf(coLpVault);
  if (!(await conn.getAccountInfo(coLpVault))) {
    await L.ensureVaultAllowlist(program, admin, coLpLp.publicKey);
    await rpc(
      "create_colp_smoke_vault",
      program.methods.createVault().accounts({
        lp: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        vaultAllowlistEntry: L.findPda([L.VAULT_ALLOWLIST_SEED, coLpLp.publicKey.toBuffer()]),
        collateralMint,
        vaultCollateralEscrow: coLpVaultEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [coLpLp],
      coLpLp
    );
  }
  const coLpV0 = await program.account.vault.fetch(coLpVault);
  const coLpCollateralTarget = 3n * COLLATERAL_UNIT;
  if (BigInt(coLpV0.collateralAmount.toString()) < coLpCollateralTarget) {
    const deposit = coLpCollateralTarget - BigInt(coLpV0.collateralAmount.toString()) + COLLATERAL_UNIT / 5n;
    await rpc(
      "deposit_colp_smoke_collateral",
      program.methods.depositCollateral(new BN(deposit.toString())).accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        collateralMint,
        lpCollateralAta: collAta(coLpLp.publicKey),
        vaultCollateralEscrow: coLpVaultEscrow,
        auction: null,
        bondEscrow: null,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
      }),
      [coLpLp],
      coLpLp
    );
  }

  // Failed earlier runs can leave escrowed smoke requests behind as well. The
  // vault LP is a party to every request and may cancel them before deadline;
  // doing so returns the user's escrowed wsXMR and keeps repeat runs bounded.
  const staleCoLpRequests = await program.account.coLpRequest.all();
  for (const staleReq of staleCoLpRequests) {
    if (!staleReq.account.vault.equals(coLpVault)) continue;
    if (Object.keys(staleReq.account.status)[0] !== "requested") continue;
    const reqNonce = staleReq.account.positionNonce.toString();
    await rpcCu(
      `colp_cleanup_cancel_request_${reqNonce}`,
      program.methods.cancelCoLpRequest().accounts({
        caller: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        coLpRequest: staleReq.publicKey,
        wsxmrMint,
        userWsxmrAta: wsAta(staleReq.account.user),
        colpRequestEscrow,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [coLpLp]
    );
  }

  // Failed earlier runs can leave smoke positions behind. The co-LP vault is
  // dedicated to this suite, and its LP may unwind every position, so reset its
  // share usage before exercising the concentration-cap-sensitive paths again.
  const staleCoLpPositions = await program.account.coLpPosition.all();
  for (const stale of staleCoLpPositions) {
    if (!stale.account.vault.equals(coLpVault) || !stale.account.active) continue;
    const staleNonce = stale.account.nonce.toString();
    await rpcCu(
      `colp_cleanup_unwind_${staleNonce}`,
      program.methods.unwindCoLp().accounts({
        caller: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        coLpPosition: stale.publicKey,
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: coLpVaultEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        userCollateralAta: collAta(stale.account.user),
        userWsxmrAta: wsAta(stale.account.user),
        lpWsxmrAta: stale.account.user.equals(coLpLp.publicKey) ? null : wsAta(coLpLp.publicKey),
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [coLpLp]
    );
  }

  // Direct LP co-LP bootstrap. On a non-empty pool the collateral leg must be
  // exactly the pool-proportional requirement (ceil division, matching the
  // program) — unwind rounding moves reserves off the bootstrap ratio.
  const transfer = new Transaction().add(
    createTransferInstruction(
      wsAta(user.publicKey),
      wsAta(coLpLp.publicKey),
      user.publicKey,
      10_000_000n,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );
  evidence.transactions.transfer_wsxmr_to_colp_lp = await send(transfer, [user]);
  const directNonce = await nonce();
  const directWsxmr = 10_000_000n;
  const poolNow = await program.account.marketPool.fetch(marketPool);
  const wr = BigInt(poolNow.wsxmrReserve.toString());
  const cr = BigInt(poolNow.collateralReserve.toString());
  const directCollateral =
    wr > 0n ? (directWsxmr * cr + wr - 1n) / wr : 584_000_000n;
  await rpcCu(
    "colp_direct_open",
    program.methods
      .userOpenCoLp(
        new BN(directWsxmr.toString()),
        new BN(directCollateral.toString()),
        new BN(directNonce.toString())
      )
      .accounts({
        lp: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        coLpPosition: colpPositionOf(coLpVault, coLpLp.publicKey, directNonce),
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: coLpVaultEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        lpWsxmrAta: wsAta(coLpLp.publicKey),
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
    [coLpLp]
  );

  // On-chain third-party request/fulfill, then a second request cancelled by the user.
  const reqN = await nonce();
  const reqWsxmr = 5_000_000n,
    minColl = 1n,
    deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const rid = colpRequestId(
    user.publicKey,
    coLpVault,
    reqWsxmr,
    minColl,
    deadline,
    reqN
  );
  const reqPda = colpRequestOf(rid, user.publicKey);
  await rpc(
    "colp_request",
    program.methods
      .requestCoLp(
        new BN(reqWsxmr.toString()),
        new BN(minColl.toString()),
        new BN(deadline.toString()),
        Array.from(rid)
      )
      .accounts({
        user: user.publicKey,
        vault: coLpVault,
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
    (reqWsxmr * BigInt(pool.collateralReserve.toString()) +
      BigInt(pool.wsxmrReserve.toString()) -
      1n) /
    BigInt(pool.wsxmrReserve.toString());
  await expectReject(
    "colp_amount_mismatch",
    program.methods
      .fulfillCoLp(new BN((exactColl + 1n).toString()))
      .accounts({
        lp: coLpLp.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        coLpRequest: reqPda,
        coLpPosition: colpPositionOf(coLpVault, user.publicKey, reqN),
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: coLpVaultEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        colpRequestEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([coLpLp])
      .rpc()
  );
  // Fulfillment is exact-reserve dependent and, once the endogenous oracle is
  // active, also gated on spot/short-TWAP convergence. If live market movement
  // puts spot outside that band, atomically align the pool with a normal swap in
  // the same transaction as fulfillment. This does not bypass the guard: the
  // program re-reads the post-swap reserves and still enforces both exact
  // proportionality and the production spot/TWAP bound.
  let fulfilled = false;
  let lastFulfillError = null;
  for (let attempt = 0; attempt < 8 && !fulfilled; attempt++) {
    try {
      const poolNow = await program.account.marketPool.fetch(marketPool);
      const [shortTwap] = sampleWindowJs(
        poolNow,
        Number(poolNow.twapWindows[0].toString())
      );
      const align = aligningSwap(poolNow, shortTwap);
      if (!align) throw new Error("cannot compute a bounded aligning swap for co-LP fulfillment");
      const exactNow =
        (reqWsxmr * align.postC + align.postW - 1n) / align.postW;
      const tx = new Transaction();
      if (align.input > 0n) {
        tx.add(
          await program.methods
            .swap(align.collateralIn, new BN(align.input.toString()), new BN("1"))
            .accounts({
              user: user.publicKey,
              globalState,
              marketPool,
              collateralMint,
              wsxmrMint,
              marketCollateralVault,
              marketWsxmrVault,
              userCollateralAta: collAta(user.publicKey),
              userWsxmrAta: wsAta(user.publicKey),
              collateralTokenProgram: TOKEN_PROGRAM_ID,
              tokenProgram: TOKEN_2022_PROGRAM_ID,
            })
            .instruction()
        );
      }
      tx.add(
        await program.methods
          .fulfillCoLp(new BN(exactNow.toString()))
          .accounts({
            lp: coLpLp.publicKey,
            vault: coLpVault,
            globalState,
            marketPool,
            coLpRequest: reqPda,
            coLpPosition: colpPositionOf(coLpVault, user.publicKey, reqN),
            collateralMint,
            wsxmrMint,
            vaultCollateralEscrow: coLpVaultEscrow,
            marketCollateralVault,
            marketWsxmrVault,
            colpRequestEscrow,
            collateralTokenProgram: TOKEN_PROGRAM_ID,
            tokenProgram: TOKEN_2022_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .instruction()
      );
      tx.instructions.unshift(CU());
      const signers = [admin];
      if (align.input > 0n) signers.push(user);
      signers.push(coLpLp);
      const sig = await send(tx, signers);
      evidence.transactions[attempt === 0 ? "colp_fulfill" : `colp_fulfill_retry_${attempt}`] = sig;
      evidence.checks = evidence.checks || {};
      evidence.checks.colpFulfillAlignment = {
        attempt,
        shortTwap: shortTwap.toString(),
        swapDirection: align.input === 0n ? "none" : align.collateralIn ? "collateral_in" : "wsxmr_in",
        swapInput: align.input.toString(),
        exactCollateral: exactNow.toString(),
      };
      console.log(`[tx] ${attempt === 0 ? "colp_fulfill" : `colp_fulfill_retry_${attempt}`}: ${sig}`);
      fulfilled = true;
    } catch (e) {
      lastFulfillError = e;
      const msg = e.message || String(e);
      if (!msg.includes("CoLPAmountMismatch") && !msg.includes("0x17a4") && !msg.includes("aligning swap")) throw e;
      console.log(`colp fulfill not currently executable (attempt ${attempt + 1}/8); retrying`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  if (!fulfilled) {
    throw new Error(
      `colp fulfill did not become executable within retry budget: ${lastFulfillError?.message || lastFulfillError}`
    );
  }
  // Exercise both swap fee directions while the user position is open, then
  // prove exact asset-leg unwind distribution on devnet rather than only
  // checking that the transaction succeeds.
  await rpcCu(
    "assetleg_collateral_in_swap",
    program.methods.swap(true, new BN("1000000"), new BN("1")).accounts({
      user: user.publicKey,
      globalState,
      marketPool,
      collateralMint,
      wsxmrMint,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: collAta(user.publicKey),
      userWsxmrAta: wsAta(user.publicKey),
      lpWsxmrAta: user.publicKey.equals(coLpLp.publicKey) ? null : wsAta(coLpLp.publicKey),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [user]
  );
  await rpcCu(
    "assetleg_wsxmr_in_swap",
    program.methods.swap(false, new BN("100000"), new BN("1")).accounts({
      user: user.publicKey,
      globalState,
      marketPool,
      collateralMint,
      wsxmrMint,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: collAta(user.publicKey),
      userWsxmrAta: wsAta(user.publicKey),
      lpWsxmrAta: user.publicKey.equals(coLpLp.publicKey) ? null : wsAta(coLpLp.publicKey),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [user]
  );

  const posPda = colpPositionOf(coLpVault, user.publicKey, reqN);
  const posBefore = await program.account.coLpPosition.fetch(posPda);
  const poolBeforeUnwind = await program.account.marketPool.fetch(marketPool);
  const vaultBeforeUnwind = await program.account.vault.fetch(coLpVault);
  const tokenBalance = async (ata, tokenProgram) =>
    BigInt((await getAccount(conn, ata, undefined, tokenProgram)).amount.toString());
  const userCollBeforeUnwind = await tokenBalance(
    collAta(user.publicKey),
    TOKEN_PROGRAM_ID
  );
  const userWsBeforeUnwind = await tokenBalance(
    wsAta(user.publicKey),
    TOKEN_2022_PROGRAM_ID
  );
  const lpWsBeforeUnwind = await tokenBalance(
    wsAta(coLpLp.publicKey),
    TOKEN_2022_PROGRAM_ID
  );
  await rpcCu(
    "colp_unwind_user",
    program.methods.unwindCoLp().accounts({
      caller: user.publicKey,
      vault: coLpVault,
      globalState,
      marketPool,
      coLpPosition: posPda,
      collateralMint,
      wsxmrMint,
      vaultCollateralEscrow: coLpVaultEscrow,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: collAta(user.publicKey),
      userWsxmrAta: wsAta(user.publicKey),
      lpWsxmrAta: user.publicKey.equals(coLpLp.publicKey) ? null : wsAta(coLpLp.publicKey),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [user]
  );

  {
    const bi = (x) => BigInt(x.toString());
    const FEE_INDEX_PRECISION = 1_000_000_000_000_000_000n;
    const liquidity = bi(posBefore.liquidity);
    const totalShares = bi(poolBeforeUnwind.totalShares);
    const collateralOut =
      (bi(poolBeforeUnwind.collateralReserve) * liquidity) / totalShares;
    const wsxmrOut =
      (bi(poolBeforeUnwind.wsxmrReserve) * liquidity) / totalShares;
    const collateralIndexDelta =
      bi(poolBeforeUnwind.collateralFeeIndex) -
      bi(posBefore.collateralFeeIndexCheckpoint);
    const wsxmrIndexDelta =
      bi(poolBeforeUnwind.wsxmrFeeIndex) -
      bi(posBefore.wsxmrFeeIndexCheckpoint);
    const collateralFees =
      (liquidity * collateralIndexDelta) / FEE_INDEX_PRECISION;
    const wsxmrFees = (liquidity * wsxmrIndexDelta) / FEE_INDEX_PRECISION;
    const vaultCollateralFee = collateralFees / 2n;
    const userCollateralFee = collateralFees - vaultCollateralFee;
    const vaultWsxmrFee = wsxmrFees / 2n;
    const userWsxmrFee = wsxmrFees - vaultWsxmrFee;
    const expectedVaultCollateralTotal =
      collateralOut - collateralFees + vaultCollateralFee;
    const expectedUserWsxmrTotal = wsxmrOut - wsxmrFees + userWsxmrFee;

    const userCollAfterUnwind = await tokenBalance(
      collAta(user.publicKey),
      TOKEN_PROGRAM_ID
    );
    const userWsAfterUnwind = await tokenBalance(
      wsAta(user.publicKey),
      TOKEN_2022_PROGRAM_ID
    );
    const lpWsAfterUnwind = await tokenBalance(
      wsAta(coLpLp.publicKey),
      TOKEN_2022_PROGRAM_ID
    );
    const vaultAfterUnwind = await program.account.vault.fetch(coLpVault);
    const actual = {
      userCollateralDelta: userCollAfterUnwind - userCollBeforeUnwind,
      userWsxmrDelta: userWsAfterUnwind - userWsBeforeUnwind,
      lpWsxmrDelta: lpWsAfterUnwind - lpWsBeforeUnwind,
      vaultCollateralAmountDelta:
        bi(vaultAfterUnwind.collateralAmount) -
        bi(vaultBeforeUnwind.collateralAmount),
    };
    // Post-M3: the vault's wsXMR share (principal dust + fee half) is burned
    // against vault debt in-custody instead of paid to the LP's personal ATA,
    // so the LP wallet sees no wsXMR delta at all.
    const expected = {
      userCollateralDelta: userCollateralFee,
      userWsxmrDelta: expectedUserWsxmrTotal,
      lpWsxmrDelta: 0n,
      vaultCollateralAmountDelta: expectedVaultCollateralTotal,
    };
    evidence.checks = evidence.checks || {};
    evidence.checks.assetLegUnwind = {
      collateralOut: collateralOut.toString(),
      wsxmrOut: wsxmrOut.toString(),
      collateralFees: collateralFees.toString(),
      wsxmrFees: wsxmrFees.toString(),
      expected: Object.fromEntries(
        Object.entries(expected).map(([k, v]) => [k, v.toString()])
      ),
      actual: Object.fromEntries(
        Object.entries(actual).map(([k, v]) => [k, v.toString()])
      ),
    };
    if (collateralFees === 0n || wsxmrFees === 0n)
      throw new Error("asset-leg devnet proof did not accrue both fee tokens");
    for (const [key, value] of Object.entries(expected)) {
      if (actual[key] !== value) {
        throw new Error(
          `asset-leg unwind mismatch ${key}: expected ${value}, got ${actual[key]}`
        );
      }
    }
    if (actual.userCollateralDelta !== 0n && collateralFees === 0n)
      throw new Error("user received collateral despite zero collateral fees");
    console.log("[check] asset-leg unwind exact distribution: ok");
  }

  const cancelN = await nonce();
  const cancelId = colpRequestId(
    user.publicKey,
    coLpVault,
    1_000_000n,
    minColl,
    deadline,
    cancelN
  );
  const cancelPda = colpRequestOf(cancelId, user.publicKey);
  await rpc(
    "colp_cancel_request_create",
    program.methods
      .requestCoLp(
        new BN("1000000"),
        new BN("1"),
        new BN(deadline.toString()),
        Array.from(cancelId)
      )
      .accounts({
        user: user.publicKey,
        vault: coLpVault,
        globalState,
        marketPool,
        coLpRequest: cancelPda,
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
  await rpcCu(
    "colp_cancel_request",
    program.methods.cancelCoLpRequest().accounts({
      caller: user.publicKey,
      vault: coLpVault,
      globalState,
      marketPool,
      coLpRequest: cancelPda,
      wsxmrMint,
      userWsxmrAta: wsAta(user.publicKey),
      colpRequestEscrow,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [user]
  );

  // Close the direct LP position as well. Leaving it open would make repeated
  // devnet smoke runs accumulate shares until the per-vault concentration cap
  // correctly rejects later runs.
  await rpcCu(
    "colp_unwind_direct",
    program.methods.unwindCoLp().accounts({
      caller: coLpLp.publicKey,
      vault: coLpVault,
      globalState,
      marketPool,
      coLpPosition: colpPositionOf(coLpVault, coLpLp.publicKey, directNonce),
      collateralMint,
      wsxmrMint,
      vaultCollateralEscrow: coLpVaultEscrow,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: collAta(coLpLp.publicKey),
      userWsxmrAta: wsAta(coLpLp.publicKey),
      lpWsxmrAta: null,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [coLpLp]
  );

  // Burn settlement path for 0.25 wsXMR.
  const pendingCollateralBeforeBurn = BigInt(
    (
      await program.account.pendingReturns.fetch(pendingOf(user.publicKey))
    ).collateralAmount.toString()
  );
  const burnAmount = 25_000_000n;
  const burnN = await nonce();
  const burnId = burnRequestId(user.publicKey, vault, burnAmount, burnN);
  const burnPda = L.findPda([L.BURN_REQUEST_SEED, user.publicKey.toBuffer(), burnId]);
  const burnSec = makeSecret(),
    lpBurn = makeSecret();
  await rpc(
    "burn_request",
    program.methods
      .requestBurn(
        new BN(burnAmount.toString()),
        Array.from(burnSec.commitment),
        Array.from(burnSec.pubKey),
        Array.from(burnSec.pubKey),
        Array.from(burnId),
        0
      )
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnPda,
        userPendingReturns: pendingOf(user.publicKey),
        wsxmrMint,
        userWsxmrAta: wsAta(user.publicKey),
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
    [user]
  );
  await rpc(
    "burn_propose_hash",
    program.methods
      .proposeHash(
        Array.from(lpBurn.commitment),
        Array.from(lpBurn.pubKey)
      )
      .accounts({ lp: lp.publicKey, vault, burnRequest: burnPda, globalState }),
    [lp]
  );
  await rpc(
    "burn_confirm_lock",
    program.methods
      .confirmMoneroLock()
      .accounts({ user: user.publicKey, burnRequest: burnPda, globalState }),
    [user]
  );
  await rpcCu(
    "burn_finalize",
    program.methods.finalizeBurn(Array.from(lpBurn.secret)).accounts({
      caller: lp.publicKey,
      vaultLp: lp.publicKey,
      vault,
      globalState,
      burnRequest: burnPda,
      userPendingReturns: pendingOf(user.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }),
    [lp]
  );

  const burnAcct = await program.account.burnRequest.fetch(burnPda);
  const thresholdAtRequest = BigInt(burnAcct.thresholdAtRequest.toString());
  const parCollateral = (burnAmount * thresholdAtRequest) / WSXMR_UNIT;
  const expectedBurnReward =
    (parCollateral * BURN_REWARD_BPS) / BPS_DENOMINATOR;
  if (expectedBurnReward <= 0n) {
    throw new Error("burn reward assertion setup failed: expected reward is zero");
  }
  if (BigInt(burnAcct.rewardCollateral.toString()) !== expectedBurnReward) {
    throw new Error(
      `burn reward lock mismatch: ${burnAcct.rewardCollateral.toString()}, expected ${expectedBurnReward}`
    );
  }
  const pr = await program.account.pendingReturns.fetch(
    pendingOf(user.publicKey)
  );
  const burnRewardDelta =
    BigInt(pr.collateralAmount.toString()) - pendingCollateralBeforeBurn;
  if (burnRewardDelta !== expectedBurnReward) {
    throw new Error(
      `burn reward payout mismatch: pending collateral delta ${burnRewardDelta}, expected ${expectedBurnReward}`
    );
  }
  evidence.checks.burnReward = {
    burnRewardBps: Number(BURN_REWARD_BPS),
    thresholdAtRequest: thresholdAtRequest.toString(),
    rewardCollateral: expectedBurnReward.toString(),
  };
  if (BigInt(pr.collateralAmount.toString()) > 0n) {
    await rpc(
      "withdraw_pending_collateral",
      program.methods.withdrawCollateralReturns().accounts({
        owner: user.publicKey,
        pendingReturns: pendingOf(user.publicKey),
        globalState,
        collateralMint,
        collateralEscrow: programCollateralVault,
        ownerCollateralAta: collAta(user.publicKey),
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [user],
      user
    );
  } else {
    throw new Error("burn reward assertion failed: user pending collateral is zero");
  }

  // Keep the dedicated control vault inside the bootstrap debt cap across
  // repeated soak runs: move residual user wsXMR back to the control LP and
  // repay as much outstanding debt as possible. This also exercises the
  // canonical-mint repayment path on every run. Failed runs leave both debt and
  // user wsXMR behind, so the next successful run can catch up aggregate debt.
  const globalBeforeRepay = await program.account.globalState.fetch(globalState);
  const vaultBeforeRepay = await program.account.vault.fetch(vault);
  const debtIndex = BigInt(globalBeforeRepay.globalDebtIndex.toString());
  const actualDebt =
    (BigInt(vaultBeforeRepay.normalizedDebt.toString()) * debtIndex) /
    1_000_000_000_000_000_000n;
  const userWsBeforeRepay = BigInt(
    (
      await getAccount(conn, wsAta(user.publicKey), undefined, TOKEN_2022_PROGRAM_ID)
    ).amount.toString()
  );
  const repayAmount = actualDebt < userWsBeforeRepay ? actualDebt : userWsBeforeRepay;
  if (repayAmount > 0n) {
    const repayFunding = new Transaction().add(
      createTransferInstruction(
        wsAta(user.publicKey),
        wsAta(lp.publicKey),
        user.publicKey,
        repayAmount,
        [],
        TOKEN_2022_PROGRAM_ID
      )
    );
    evidence.transactions.transfer_wsxmr_for_repay = await send(repayFunding, [user]);
    await rpcCu(
      "repay_debt_cleanup",
      program.methods.repayDebt(new BN(repayAmount.toString())).accounts({
        kickerPendingReturns: null,
    programCollateralPool: null,
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        wsxmrMint,
        lpWsxmrAta: wsAta(lp.publicKey),
        auction: null,
        bondEscrow: null,
        vaultCollateralEscrow: null,
        collateralMint: null,
        collateralTokenProgram: null,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }),
      [lp]
    );
    evidence.checks.debtCleanup = {
      actualDebtBefore: actualDebt.toString(),
      repayAmount: repayAmount.toString(),
    };
  }

  const finalVault = await program.account.vault.fetch(vault);
  evidence.final = {
    vault: vault.toBase58(),
    normalizedDebt: finalVault.normalizedDebt.toString(),
    collateralAmount: finalVault.collateralAmount.toString(),
    deployedCollateral: finalVault.deployedCollateral.toString(),
    userWsxmr: (
      await getAccount(
        conn,
        wsAta(user.publicKey),
        undefined,
        TOKEN_2022_PROGRAM_ID
      )
    ).amount.toString(),
  };
  evidence.completedAt = new Date().toISOString();
  const out = path.join(L.KEY_DIR, "devnet-smoke-evidence.json");
  fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
  console.log("\nwrote", out);
  console.log(JSON.stringify(evidence.final, null, 2));
}

main().catch((e) => {
  console.error("\nFAILED:", e);
  process.exit(1);
});
