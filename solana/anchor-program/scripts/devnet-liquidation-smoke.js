#!/usr/bin/env node
// devnet-liquidation-smoke.js — bounded devnet proof of the liquidation challenge
// path that can complete without waiting 25.5h of production auction timing:
//   bonded kick opens → LP acts in grace with a covered deposit → kick cancels
//   and the kicker bond is paid into vault equity.
// Full open/bid/settle execution is covered in local-validator tests with the
// explicit test-lifecycle timing feature; production devnet timing intentionally
// makes a complete auction slow rather than test-only/insecure.
"use strict";

const fs = require("fs");
const path = require("path");
const {
  PublicKey,
  SystemProgram,
  Transaction,
  Keypair,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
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

const globalState = new PublicKey(cfg.globalState);
const collateralMint = new PublicKey(cfg.collateralMint);
const marketPool = new PublicKey(cfg.market.pool);
const COLLATERAL_UNIT = 1_000_000n;
const collAta = (owner) =>
  getAssociatedTokenAddressSync(collateralMint, owner, true, TOKEN_PROGRAM_ID);
const vaultOf = (owner) => L.findPda([L.VAULT_SEED, owner.toBuffer()]);
const vaultEscrowOf = (vault) =>
  L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
const auctionOf = (vault) => L.findPda([L.AUCTION_SEED, vault.toBuffer()]);
const bondEscrowOf = (vault) =>
  L.findPda([L.AUCTION_BOND_SEED, vault.toBuffer()]);

const evidence = {
  startedAt: new Date().toISOString(),
  transactions: {},
  checks: {},
};
async function tx(name, builder, signers, payer = admin) {
  const built = await builder.transaction();
  const sig = await L.sendAndConfirm(built, [payer, ...signers]);
  evidence.transactions[name] = sig;
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
async function ensureCollateralAta(owner) {
  const ata = collAta(owner);
  if (!(await conn.getAccountInfo(ata))) {
    const create = new Transaction().add(
      createAssociatedTokenAccountInstruction(
        admin.publicKey,
        ata,
        owner,
        collateralMint,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    await L.sendAndConfirm(create, [admin]);
  }
  return ata;
}
async function mintCollateral(destination, amount) {
  const mintTx = new Transaction().add(
    createMintToInstruction(
      collateralMint,
      destination,
      admin.publicKey,
      amount,
      [],
      TOKEN_PROGRAM_ID
    )
  );
  return L.sendAndConfirm(mintTx, [admin]);
}

async function main() {
  const lp = L.keypairOrNew("smoke-lp.json");
  const kicker = L.keypairOrNew("smoke-user.json");
  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  const auction = auctionOf(vault);
  const bondEscrow = bondEscrowOf(vault);
  console.log(
    "vault:",
    vault.toBase58(),
    "lp:",
    lp.publicKey.toBase58(),
    "kicker:",
    kicker.publicKey.toBase58()
  );

  if ((await conn.getBalance(kicker.publicKey)) < 0.02 * LAMPORTS_PER_SOL) {
    await L.sendAndConfirm(
      new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: admin.publicKey,
          toPubkey: kicker.publicKey,
          lamports: 0.03 * LAMPORTS_PER_SOL,
        })
      ),
      [admin]
    );
  }
  await ensureCollateralAta(kicker.publicKey);
  await mintCollateral(collAta(kicker.publicKey), 10n * COLLATERAL_UNIT);

  const before = await program.account.vault.fetch(vault);
  if (before.kickActive)
    throw new Error(
      "vault already has an active kick; refusing to overwrite state"
    );
  if (BigInt(before.normalizedDebt.toString()) === 0n)
    throw new Error("vault has no debt; run devnet-smoke first");

  await tx(
    "kick",
    program.methods.kick().accounts({
      kicker: kicker.publicKey,
      vault,
      auction,
      collateralMint,
      kickerCollateralAta: collAta(kicker.publicKey),
      bondEscrow,
      globalState,
      marketPool,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }),
    [kicker],
    kicker
  );

  const kicked = await program.account.vault.fetch(vault);
  const auctionAfterKick = await program.account.auction.fetch(auction);
  evidence.checks.kickActive = kicked.kickActive === true;
  evidence.checks.auctionActive = auctionAfterKick.active === true;
  evidence.checks.bond = auctionAfterKick.bond.toString();
  if (!kicked.kickActive || !auctionAfterKick.active)
    throw new Error("kick did not activate");

  // LP liveness action during grace. The vault is already covered, so even a
  // one-base-unit deposit proves liveness and cancels the challenge; the bond
  // becomes vault equity rather than being returned to the kicker.
  await tx(
    "grace_deposit_cancels_kick",
    program.methods.depositCollateral(new BN("1")).accounts({
      lp: lp.publicKey,
      vault,
      globalState,
      marketPool,
      collateralMint,
      lpCollateralAta: collAta(lp.publicKey),
      vaultCollateralEscrow: vaultEscrow,
      auction,
      bondEscrow,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
    }),
    [lp],
    lp
  );

  const after = await program.account.vault.fetch(vault);
  const auctionAfterCancel = await program.account.auction.fetch(auction);
  const collateralDelta =
    BigInt(after.collateralAmount.toString()) -
    BigInt(kicked.collateralAmount.toString());
  evidence.checks.kickCancelled = after.kickActive === false;
  evidence.checks.auctionInactive = auctionAfterCancel.active === false;
  evidence.checks.collateralDeltaIncludingBond = collateralDelta.toString();
  evidence.final = {
    vault: vault.toBase58(),
    debt: after.normalizedDebt.toString(),
    collateralAmount: after.collateralAmount.toString(),
    note: "bond plus one-unit deposit should be credited to vault collateral when cancellation succeeds",
  };
  if (after.kickActive || auctionAfterCancel.active)
    throw new Error("kick was not cancelled in grace");
  if (collateralDelta < BigInt(auctionAfterKick.bond.toString()))
    throw new Error("bond was not paid into vault equity");

  evidence.completedAt = new Date().toISOString();
  const out = path.join(L.KEY_DIR, "devnet-liquidation-evidence.json");
  fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
  console.log("\nwrote", out);
  console.log(JSON.stringify(evidence.final, null, 2));
}

main().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
