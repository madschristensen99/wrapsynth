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
const collateralMint = new PublicKey(cfg.collateralMint);
const marketPool = new PublicKey(cfg.market.pool);
const COLLATERAL_UNIT = 1_000_000_000n; // 1 SOL in lamports (9-decimal WSOL)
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
// WSOL has no mint authority: fund `owner`'s collateral ATA by wrapping admin
// native SOL into it (create ATA idempotent + transfer + SyncNative).
async function mintCollateral(owner, amount) {
  const wrapTx = new Transaction().add(
    ...L.wrapFundingIxs(admin.publicKey, owner, BigInt(amount))
  );
  return L.sendAndConfirm(wrapTx, [admin]);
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
  await mintCollateral(kicker.publicKey, 2n * COLLATERAL_UNIT);

  const before = await program.account.vault.fetch(vault);
  if (before.kickActive)
    throw new Error(
      "vault already has an active kick; refusing to overwrite state"
    );
  if (BigInt(before.normalizedDebt.toString()) === 0n)
    throw new Error("vault has no debt; run devnet-smoke first");

  // The smoke vault is intentionally very over-collateralized at its normal
  // static terms. For this bounded challenge-path proof, temporarily raise the
  // vault's own declared terms far enough that the same vault is honestly
  // under-covered, then restore the original terms after the grace cancel. This
  // exercises the production kick path rather than using test-only program code.
  const poolBefore = await program.account.marketPool.fetch(marketPool);
  const globalBefore = await program.account.globalState.fetch(globalState);
  const WSXMR_DECIMALS = 100_000_000n;
  const DEBT_INDEX_PRECISION = 1_000_000_000_000_000_000n;
  const BPS_DENOMINATOR = 10_000n;
  const DEPLOYED_HAIRCUT_BPS = 7_000n;
  const bi = (x) => BigInt(x.toString());
  const actualDebt =
    (bi(before.normalizedDebt) * bi(globalBefore.globalDebtIndex)) /
    DEBT_INDEX_PRECISION;
  const obligations = actualDebt + bi(before.pendingDebt);
  const principalReserve =
    bi(poolBefore.collateralReserve) - bi(poolBefore.collateralFeesUnclaimed || 0);
  const currentCollateralLeg =
    bi(poolBefore.totalShares) === 0n
      ? 0n
      : (principalReserve * bi(before.coLpShares)) / bi(poolBefore.totalShares);
  const conservativeLeg =
    currentCollateralLeg < bi(before.deployedCollateral)
      ? currentCollateralLeg
      : bi(before.deployedCollateral);
  const deployedBacking = (conservativeLeg * DEPLOYED_HAIRCUT_BPS) / BPS_DENOMINATOR;
  const freeCollateral = bi(before.collateralAmount) - bi(before.lockedCollateral);
  const backingBefore = freeCollateral + deployedBacking;
  if (obligations === 0n) throw new Error("vault has no actual debt");

  // Target a meaningful but recoverable shortfall: required backing is about
  // 250 collateral units above current backing. Exact integer requirements are
  // recomputed after selecting the threshold, then the LP deposits the precise
  // amount needed to become covered again in grace.
  const targetShortfall = 2n * COLLATERAL_UNIT;
  const challengeThreshold =
    ((backingBefore + targetShortfall) * WSXMR_DECIMALS) / obligations + 1n;
  const originalThreshold = bi(before.thresholdLamportsPerWsxmr);
  evidence.checks.challengeSetup = {
    originalThreshold: originalThreshold.toString(),
    challengeThreshold: challengeThreshold.toString(),
    backingBefore: backingBefore.toString(),
    obligations: obligations.toString(),
  };
  await tx(
    "raise_threshold_for_challenge",
    program.methods
      .setThreshold(new BN(challengeThreshold.toString()))
      .accounts({ lp: lp.publicKey, vault }),
    [lp],
    lp
  );
  const requiredAtChallenge = (obligations * challengeThreshold) / WSXMR_DECIMALS;
  if (requiredAtChallenge <= backingBefore)
    throw new Error("challenge threshold did not make vault under-covered");
  const recoveryDeposit = requiredAtChallenge - backingBefore + 1n;
  evidence.checks.challengeSetup.requiredAtChallenge = requiredAtChallenge.toString();
  evidence.checks.challengeSetup.recoveryDeposit = recoveryDeposit.toString();

  try {
    await tx(
      "kick",
      program.methods.kick().accounts({
        kicker: kicker.publicKey,
        vault,
        auction,
        collateralMint,
        kickerCollateralAta: collAta(kicker.publicKey),
        kickerPendingReturns: L.findPda([L.PENDING_RETURNS_SEED || Buffer.from('pending_returns'), kicker.publicKey.toBuffer()]),
        bondEscrow,
        globalState,
        marketPool,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [kicker],
      kicker
    );
  } catch (e) {
    // If kick never activated (for example because this vault is still in the
    // production cooldown from a prior proof), do not leave the smoke vault
    // pinned at the artificially high challenge terms.
    await tx(
      "restore_threshold_after_failed_kick",
      program.methods
        .setThreshold(new BN(originalThreshold.toString()))
        .accounts({ lp: lp.publicKey, vault }),
      [lp],
      lp
    ).catch((restoreErr) => {
      console.error("threshold restore after failed kick also failed:", restoreErr.message);
    });
    throw e;
  }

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
  {
    const lpAta = collAta(lp.publicKey);
    let lpBal = 0n;
    try { lpBal = BigInt((await getAccount(conn, lpAta, undefined, TOKEN_PROGRAM_ID)).amount.toString()); } catch {}
    if (lpBal < recoveryDeposit) await mintCollateral(lp.publicKey, recoveryDeposit - lpBal + COLLATERAL_UNIT / 10n);
  }
  await tx(
    "grace_deposit_cancels_kick",
    program.methods.depositCollateral(new BN(recoveryDeposit.toString())).accounts({
      kickerPendingReturns: null,
    programCollateralPool: null,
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
    note: "bond plus recovery deposit should be credited to vault collateral when cancellation succeeds",
  };
  if (after.kickActive || auctionAfterCancel.active)
    throw new Error("kick was not cancelled in grace");
  if (collateralDelta < BigInt(auctionAfterKick.bond.toString()))
    throw new Error("bond was not paid into vault equity");

  await tx(
    "restore_threshold",
    program.methods
      .setThreshold(new BN(originalThreshold.toString()))
      .accounts({ lp: lp.publicKey, vault }),
    [lp],
    lp
  );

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
