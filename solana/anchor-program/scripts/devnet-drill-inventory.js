#!/usr/bin/env node
// devnet-drill-inventory.js — fund the adversarial-drill seed LP with wsXMR
// inventory by depositing WSOL collateral into its vault and running the LP
// self-mint handshake. Devnet only: the LP marks its own mint ready, so no
// XMR moves; the minted debt is fully collateral-backed at the static floor.
//
//   node scripts/devnet-drill-inventory.js [wsxmr amount, default 0.45]
//   DRILL_VAULT_KEY=dist-lp-1.json node scripts/devnet-drill-inventory.js 0.25
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  PublicKey, SystemProgram, Transaction, ComputeBudgetProgram,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const { keccak_256 } = require("@noble/hashes/sha3");
const { Point } = require("@noble/ed25519");
const L = require("./devnet-lib");

const cfg = JSON.parse(fs.readFileSync(path.join(L.KEY_DIR, "devnet-config.json"), "utf8"));
const admin = L.adminKeypair();
const conn = L.conn;
const program = L.loadProgram(admin);
const BN = anchor.BN;

const globalState = new PublicKey(cfg.globalState);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const marketPool = new PublicKey(cfg.market.pool);
const collateralMint = new PublicKey(cfg.collateralMint);
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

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
const mintRequestId = (initiator, vault, xmrAmt, commitment, n) =>
  Buffer.from(keccak_256(Buffer.concat([initiator.toBuffer(), vault.toBuffer(), le64(xmrAmt), commitment, le64(n)])));
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const collAta = (owner) => getAssociatedTokenAddressSync(collateralMint, owner, false, TOKEN_PROGRAM_ID);
const vaultEscrowOf = (vault) => L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
const pendingOf = (owner) => L.findPda([L.PENDING_RETURNS_SEED, owner.toBuffer()]);

async function rpc(name, builder, signers) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await L.sendAndConfirm(tx, signers);
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}

async function main() {
  const targetWsxmr = BigInt(Math.round(parseFloat(process.argv[2] || "0.45") * 1e8));
  if ((await conn.getGenesisHash()) !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") {
    throw new Error("not devnet");
  }
  const lp = L.loadKeypair(path.join(L.KEY_DIR, process.env.DRILL_VAULT_KEY || "oracle-lp-1.json"));
  const vault = L.findPda([L.VAULT_SEED, lp.publicKey.toBuffer()]);
  const vaultEscrow = vaultEscrowOf(vault);

  // Collateral required at the static 15 SOL/wsXMR floor, minus whatever
  // backing headroom the vault already has above the floor for current debt.
  const v = await program.account.vault.fetch(vault);
  const debt = BigInt(v.normalizedDebt.toString());
  const escrowBal = BigInt(v.collateralAmount.toString());
  const FLOOR = 15n * 1_000_000_000n / 100_000_000n; // 15 SOL per 1.0 wsXMR, raw ratio
  const requiredFor = (d) => (d * 15n * 10n) / 1n; // raw wsXMR (1e8) -> lamports: d/1e8*15*1e9 = d*150
  const backingAfter = escrowBal + 0n;
  const newDebt = debt + targetWsxmr;
  const requiredTotal = newDebt * 150n * 110n / 100n + 20_000_000n; // 10% margin for debt-index accrual + fees
  const needColl = requiredTotal > escrowBal ? requiredTotal - escrowBal : 0n;
  console.log(`vault debt ${debt} backing ${escrowBal}; minting ${targetWsxmr} raw; need collateral +${needColl} lamports`);

  if (needColl > 0n) {
    const ata = collAta(lp.publicKey);
    const ataInfo = await conn.getAccountInfo(ata);
    const tx = new Transaction();
    if (!ataInfo) {
      const { createAssociatedTokenAccountInstruction, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
      tx.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata, lp.publicKey, collateralMint, TOKEN_PROGRAM_ID));
    }
    tx.add(...L.wrapFundingIxs(admin.publicKey, lp.publicKey, needColl));
    await L.sendAndConfirm(tx, [admin]);
    console.log("wrapped + funded LP WSOL ata");
    await rpc(
      "deposit_collateral",
      program.methods.depositCollateral(new BN(needColl.toString())).accounts({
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
      [lp]
    );
  }

  // initiate_mint requires a pre-existing PendingReturns account. Fresh drill
  // vaults do not have one; create it idempotently before the handshake.
  const lpPending = pendingOf(lp.publicKey);
  if (!(await conn.getAccountInfo(lpPending))) {
    await rpc(
      "initialize_pending_returns",
      program.methods.initializePendingReturns().accounts({
        owner: lp.publicKey,
        pendingReturns: lpPending,
        systemProgram: SystemProgram.programId,
      }),
      [lp]
    );
  }

  // Self-mint handshake: initiate -> provide_lp_key -> set_ready -> reveal -> finalize.
  const sec = makeSecret();
  const lpSec = makeSecret();
  const xmrAmount = targetWsxmr * 10_000n;
  const n = L.newRequestNonce();
  const id = mintRequestId(lp.publicKey, vault, xmrAmount, sec.commitment, n);
  const req = L.findPda([L.MINT_REQUEST_SEED, lp.publicKey.toBuffer(), id]);
  await rpc(
    "mint_initiate",
    program.methods
      .initiateMint(new BN(xmrAmount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey), Array.from(id), 1000, new BN("18446744073709551615"))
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
      .provideLpKey(Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment))
      .accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }),
    [lp]
  );
  await rpc(
    "mint_set_ready",
    program.methods.setMintReady().accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }),
    [lp]
  );
  await rpc(
    "mint_reveal_secret",
    program.methods.revealSecret(Array.from(sec.secret)).accounts({ caller: lp.publicKey, mintRequest: req }),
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
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: new PublicKey(cfg.programCollateralVault),
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }),
    [lp]
  );
  const bal = (await conn.getTokenAccountBalance(wsAta(lp.publicKey))).value.amount;
  console.log(`done. seed LP wsXMR balance: ${bal} raw (${Number(bal) / 1e8} wsXMR)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
