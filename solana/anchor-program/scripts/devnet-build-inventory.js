#!/usr/bin/env node
// devnet-build-inventory.js — build user-side wsXMR inventory for burn drills
// on the SERVED vault via LP-self-mint handshakes with recipient=drill wallet.
// These are fixture mints (no real XMR deposit) identical in structure to the
// devnet seed: they exercise on-chain mint settlement but NOT the LP daemon —
// run annotate-fixtures.js afterward so daemon reconciliation stays meaningful.
// The backing deposit is recycled devnet capital: burns release it again.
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
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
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
const WSXMR_UNIT = 100_000_000n;
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
const send = L.sendAndConfirm;

// ─── parameters ──────────────────────────────────────────────────────────
const VAULT = new PublicKey(process.env.INVENTORY_VAULT || "814gwtESRewqo53rVyLEVzvnSKepgvYzn2XPipKLA2AX");
const LP_FILE = process.env.INVENTORY_LP_FILE || path.join(L.KEY_DIR, "oracle-lp-1.json");
const USER_FILE = process.env.INVENTORY_USER_FILE || path.join(L.KEY_DIR, "drill-user.json");
const CHUNK_WS = BigInt(process.env.INVENTORY_CHUNK_WSXMR_RAW || "5000000"); // 0.05 wsXMR per mint
const N_CHUNKS = Number(process.env.INVENTORY_CHUNKS || "6");                // 6 × 0.05 = 0.3 wsXMR
const TOPUP_SOL = BigInt(process.env.INVENTORY_TOPUP_LAMPORTS || "4500000000"); // backing top-up

const loadKp = (f) => L.loadKeypair(f);
const lp = loadKp(LP_FILE);
const user = loadKp(USER_FILE);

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
const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const nonce = () => crypto.randomBytes(32);
const mintRequestId = (initiator, vault, xmrAmt, nonce32) =>
  Buffer.from(keccak_256(Buffer.concat([initiator.toBuffer(), vault.toBuffer(), le64(xmrAmt), nonce32])));
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const collAta = (owner) => getAssociatedTokenAddressSync(collateralMint, owner, true, TOKEN_PROGRAM_ID);
const pendingOf = (owner) => L.findPda([L.PENDING_RETURNS_SEED, owner.toBuffer()]);
const vaultEscrowOf = (v) => L.findPda([L.VAULT_COLLATERAL_SEED, v.toBuffer()]);

async function rpc(label, builder, signers) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await send(tx, signers);
  console.log(`${label}: ${sig.slice(0, 20)}…`);
  return sig;
}

async function ensureWsxAta(owner, payer) {
  const ata = wsAta(owner);
  if (!(await conn.getAccountInfo(ata))) {
    const tx = new Transaction().add(
      createAssociatedTokenAccountInstruction(payer.publicKey, ata, owner, wsxmrMint, TOKEN_2022_PROGRAM_ID)
    );
    await send(tx, [payer]);
    console.log(`created wsXMR ata for ${owner.toBase58().slice(0, 8)}`);
  }
  return ata;
}

async function main() {
  console.log(`vault ${VAULT.toBase58()} lp ${lp.publicKey.toBase58()} user ${user.publicKey.toBase58()}`);
  const vaultBefore = await program.account.vault.fetch(VAULT);
  console.log(`backing before: ${(Number(vaultBefore.collateralAmount) / 1e9).toFixed(3)} SOL · debt ${(Number(vaultBefore.debtAmount) / 1e8).toFixed(4)} wsXMR`);

  // 1. fund LP + wrap + deposit backing top-up
  const lpBal = BigInt(await conn.getBalance(lp.publicKey));
  if (lpBal < TOPUP_SOL + 100_000_000n) {
    const need = TOPUP_SOL + 100_000_000n - lpBal;
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: lp.publicKey, lamports: need })
    );
    await send(tx, [admin]);
    console.log(`funded lp with ${(Number(need) / 1e9).toFixed(3)} SOL`);
  }
  await send(new Transaction().add(...L.wrapFundingIxs(lp.publicKey, lp.publicKey, TOPUP_SOL)), [lp]);
  await rpc(
    "deposit_collateral",
    program.methods.depositCollateral(new BN(TOPUP_SOL.toString())).accounts({
      kickerPendingReturns: null,
      programCollateralPool: null,
      lp: lp.publicKey,
      vault: VAULT,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: collAta(lp.publicKey),
      vaultCollateralEscrow: vaultEscrowOf(VAULT),
      auction: null,
      bondEscrow: null,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }),
    [lp]
  );

  // 2. user ATA must exist (recipient of minted wsXMR)
  await ensureWsxAta(user.publicKey, admin);

  // 3. self-mint handshake series, recipient = drill user
  for (let i = 0; i < N_CHUNKS; i++) {
    const n = nonce();
    const sec = makeSecret();
    const lpSec = makeSecret();
    const xmrAmount = CHUNK_WS * 10_000n;
    const id = mintRequestId(lp.publicKey, VAULT, xmrAmount, n);
    const req = L.findPda([L.MINT_REQUEST_SEED, lp.publicKey.toBuffer(), id]);
    await rpc(
      `mint${i}_initiate`,
      program.methods
        .initiateMint(
          new BN(xmrAmount.toString()),
          Array.from(sec.commitment),
          Array.from(sec.pubKey),
          Array.from(id),
          1000,
          new BN("18446744073709551615")
        )
        .accounts({
          initiator: lp.publicKey,
          recipient: user.publicKey,
          vault: VAULT,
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
      `mint${i}_lpkey`,
      program.methods
        .provideLpKey(Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment))
        .accounts({ lp: lp.publicKey, vault: VAULT, globalState, marketPool, mintRequest: req }),
      [lp]
    );
    await rpc(
      `mint${i}_ready`,
      program.methods.setMintReady().accounts({ lp: lp.publicKey, vault: VAULT, globalState, marketPool, mintRequest: req }),
      [lp]
    );
    await rpc(
      `mint${i}_reveal`,
      program.methods.revealSecret(Array.from(sec.secret)).accounts({ caller: lp.publicKey, mintRequest: req }),
      [lp]
    );
    await rpc(
      `mint${i}_finalize`,
      program.methods.finalizeMint().accounts({
        caller: lp.publicKey,
        vault: VAULT,
        globalState,
        marketPool,
        mintRequest: req,
        wsxmrMint,
        recipientWsxmrAta: wsAta(user.publicKey),
        lpWsxmrAta: wsAta(lp.publicKey),
        pendingReturns: pendingOf(lp.publicKey),
        collateralMint,
        vaultCollateralEscrow: vaultEscrowOf(VAULT),
        collateralEscrow: new PublicKey(cfg.programCollateralVault),
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [lp]
    );
  }

  const vaultAfter = await program.account.vault.fetch(VAULT);
  console.log(`backing after: ${(Number(vaultAfter.collateralAmount) / 1e9).toFixed(3)} SOL · debt ${(Number(vaultAfter.debtAmount) / 1e8).toFixed(4)} wsXMR`);
  const userAtaInfo = await conn.getTokenAccountBalance(wsAta(user.publicKey)).catch(() => null);
  console.log(`drill-user wsXMR balance: ${userAtaInfo?.value?.uiAmountString ?? "unknown"}`);
  console.log("NOTE: run annotate-fixtures.js on the VPS so these fixture mints do not spam daemon reconciliation");
}

main().catch((e) => { console.error(e); process.exit(1); });
