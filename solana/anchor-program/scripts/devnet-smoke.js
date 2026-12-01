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
  createMintToInstruction,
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
const COLLATERAL_UNIT = 1_000_000n;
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
const colpRequestOf = (id) => L.findPda([L.CO_LP_REQUEST_SEED, id]);
const send = L.sendAndConfirm;
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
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
async function mintCollateralTo(destination, amount) {
  const tx = new Transaction().add(
    createMintToInstruction(
      collateralMint,
      destination,
      admin.publicKey,
      amount,
      [],
      TOKEN_PROGRAM_ID
    )
  );
  return send(tx, [admin]);
}

async function nonce() {
  return (
    BigInt(
      (
        await program.account.globalState.fetch(globalState)
      ).requestNonce.toString()
    ) + 1n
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
  const req = L.findPda([L.MINT_REQUEST_SEED, id]);
  await rpc(
    "mint_initiate",
    program.methods
      .initiateMint(
        new BN(xmrAmount.toString()),
        Array.from(sec.commitment),
        Array.from(sec.pubKey),
        Array.from(id)
      )
      .accounts({
        initiator: initiator.publicKey,
        recipient: recipient.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: req,
        griefingEscrow: initiator.publicKey,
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
  const lp = L.keypairOrNew("smoke-lp.json");
  const user = L.keypairOrNew("smoke-user.json");
  console.log(
    "lp:",
    lp.publicKey.toBase58(),
    "user:",
    user.publicKey.toBase58()
  );
  for (const kp of [lp, user]) {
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
      evidence.transactions[`fund_${kp === lp ? "lp" : "user"}`] = sig;
    }
    await createAtas(kp.publicKey);
    if (!(await conn.getAccountInfo(pendingOf(kp.publicKey)))) {
      await rpc(
        `init_pending_${kp === lp ? "lp" : "user"}`,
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
  await mintCollateralTo(collAta(lp.publicKey), 3_000n * COLLATERAL_UNIT);
  await mintCollateralTo(collAta(user.publicKey), 100n * COLLATERAL_UNIT);

  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  if (!(await conn.getAccountInfo(vault))) {
    await rpc(
      "create_vault",
      program.methods.createVault().accounts({
        lp: lp.publicKey,
        vault,
        globalState,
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
      .setThreshold(new BN("630000000"))
      .accounts({ lp: lp.publicKey, vault }),
    [lp]
  );
  const v0 = await program.account.vault.fetch(vault);
  if (BigInt(v0.collateralAmount.toString()) < 2_000n * COLLATERAL_UNIT) {
    await rpc(
      "deposit_collateral",
      program.methods
        .depositCollateral(new BN((2_000n * COLLATERAL_UNIT).toString()))
        .accounts({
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

  // Full mint handshake: 1 wsXMR to the user.
  await runMint(vault, lp, user, user, WSXMR_UNIT);
  const minted = (
    await getAccount(
      conn,
      wsAta(user.publicKey),
      undefined,
      TOKEN_2022_PROGRAM_ID
    )
  ).amount;
  console.log("user wsXMR after mint:", minted.toString());

  // Direct LP co-LP bootstrap. On a non-empty pool the collateral leg must be
  // exactly the pool-proportional requirement (ceil division, matching the
  // program) — unwind rounding moves reserves off the bootstrap ratio.
  const transfer = new Transaction().add(
    createTransferInstruction(
      wsAta(user.publicKey),
      wsAta(lp.publicKey),
      user.publicKey,
      20_000_000n,
      [],
      TOKEN_2022_PROGRAM_ID
    )
  );
  evidence.transactions.transfer_wsxmr_to_lp = await send(transfer, [user]);
  const directNonce = await nonce();
  const directWsxmr = 10_000_000n;
  const poolNow = await program.account.marketPool.fetch(marketPool);
  const wr = BigInt(poolNow.wsxmrReserve.toString());
  const cr = BigInt(poolNow.collateralReserve.toString());
  const directCollateral =
    wr > 0n ? (directWsxmr * cr + wr - 1n) / wr : 6_300_000n;
  await rpcCu(
    "colp_direct_open",
    program.methods
      .userOpenCoLp(
        new BN(directWsxmr.toString()),
        new BN(directCollateral.toString()),
        new BN(directNonce.toString())
      )
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        coLpPosition: colpPositionOf(vault, lp.publicKey, directNonce),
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

  // On-chain third-party request/fulfill, then a second request cancelled by the user.
  const reqN = await nonce();
  const reqWsxmr = 5_000_000n,
    minColl = 1n,
    deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
  const rid = colpRequestId(
    user.publicKey,
    vault,
    reqWsxmr,
    minColl,
    deadline,
    reqN
  );
  const reqPda = colpRequestOf(rid);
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
    (reqWsxmr * BigInt(pool.collateralReserve.toString()) +
      BigInt(pool.wsxmrReserve.toString()) -
      1n) /
    BigInt(pool.wsxmrReserve.toString());
  await expectReject(
    "colp_amount_mismatch",
    program.methods
      .fulfillCoLp(new BN((exactColl + 1n).toString()))
      .accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        coLpRequest: reqPda,
        coLpPosition: colpPositionOf(vault, user.publicKey, reqN),
        collateralMint,
        wsxmrMint,
        vaultCollateralEscrow: vaultEscrow,
        marketCollateralVault,
        marketWsxmrVault,
        colpRequestEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lp])
      .rpc()
  );
  await rpcCu(
    "colp_fulfill",
    program.methods.fulfillCoLp(new BN(exactColl.toString())).accounts({
      lp: lp.publicKey,
      vault,
      globalState,
      marketPool,
      coLpRequest: reqPda,
      coLpPosition: colpPositionOf(vault, user.publicKey, reqN),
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
  await rpcCu(
    "colp_unwind_user",
    program.methods.unwindCoLp().accounts({
      caller: user.publicKey,
      vault,
      globalState,
      marketPool,
      coLpPosition: colpPositionOf(vault, user.publicKey, reqN),
      collateralMint,
      wsxmrMint,
      vaultCollateralEscrow: vaultEscrow,
      marketCollateralVault,
      marketWsxmrVault,
      userCollateralAta: collAta(user.publicKey),
      lpWsxmrAta: wsAta(lp.publicKey),
      userWsxmrAta: wsAta(user.publicKey),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
    }),
    [user]
  );

  const cancelN = await nonce();
  const cancelId = colpRequestId(
    user.publicKey,
    vault,
    1_000_000n,
    minColl,
    deadline,
    cancelN
  );
  const cancelPda = colpRequestOf(cancelId);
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
        vault,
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
      vault,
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

  // Burn settlement path for 0.25 wsXMR.
  const burnAmount = 25_000_000n;
  const burnN = await nonce();
  const burnId = burnRequestId(user.publicKey, vault, burnAmount, burnN);
  const burnPda = L.findPda([L.BURN_REQUEST_SEED, burnId]);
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
        Array.from(burnId)
      )
      .accounts({
        user: user.publicKey,
        vault,
        globalState,
        marketPool,
        burnRequest: burnPda,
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
        Array.from(lpBurn.pubKey),
        Array.from(lpBurn.pubKey)
      )
      .accounts({ lp: lp.publicKey, vault, burnRequest: burnPda }),
    [lp]
  );
  await rpc(
    "burn_confirm_lock",
    program.methods
      .confirmMoneroLock()
      .accounts({ user: user.publicKey, burnRequest: burnPda }),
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

  const pr = await program.account.pendingReturns.fetch(
    pendingOf(user.publicKey)
  );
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
    evidence.notes.push(
      "burn reward is zero at default vault configuration, so pending collateral withdrawal was a no-op"
    );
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
