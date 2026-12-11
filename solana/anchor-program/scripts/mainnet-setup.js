#!/usr/bin/env node
// mainnet-setup.js — one-time MAINNET provisioning after program deploy.
//
//   MAINNET_URL=https://<dedicated-mainnet-rpc> \
//   MAINNET_PROGRAM_ID=<deployed program id> \
//   ADMIN_KEY=~/.config/solana/mainnet-deployer.json \
//   node scripts/mainnet-setup.js
//
// Differences from devnet-setup.js:
//   - collateral is canonical Wrapped SOL (NATIVE_MINT, So11111...11112,
//     9 decimals, no freeze authority, no mint authority).
//   - production TWAP windows 7200/21600/86400s (2h/6h/24h).
//   - floors/caps are explicit env parameters — there is no safe default for
//     real money; the script refuses to run without them.
//   - writes mainnet/mainnet-config.json (cluster mainnet-beta) consumed by
//     the LP server (DEVNET_CONFIG env), pegBot, liquidator and frontend.
//
// This script intentionally does NOT:
//   - transfer upgrade authority or GlobalState.authority to a multisig
//     (do that the same day, AFTER smoke-verifying initialize+market, with
//     `solana program set-upgrade-authority` and the transfer_authority ix —
//     see docs/MAINNET_BETA_RUNBOOK.md §3).
//   - seed pool liquidity (LP/user co-LP bring-up is a separate step).
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  LAMPORTS_PER_SOL,
  ComputeBudgetProgram,
} = require("@solana/web3.js");
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, getMint } = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");

// Canonical Wrapped SOL on Solana (no freeze authority, no mint authority).
const NATIVE_WSOL = NATIVE_MINT;

const MAINNET_URL = process.env.MAINNET_URL || process.env.DEVNET_URL;
if (!MAINNET_URL || MAINNET_URL.includes("devnet")) {
  console.error("MAINNET_URL must point at a dedicated mainnet-beta RPC");
  process.exit(1);
}
if (!process.env.MAINNET_PROGRAM_ID) {
  console.error("MAINNET_PROGRAM_ID env required — the deployed mainnet program id");
  process.exit(1);
}
const PROGRAM_ID = new PublicKey(process.env.MAINNET_PROGRAM_ID);
if (!/^[0-9a-f]{64}$/i.test(process.env.EXPECTED_PROGRAM_SHA256 || "")) {
  console.error(
    "EXPECTED_PROGRAM_SHA256 env required — sha256 of the frozen production target/deploy/wrapsynth_vault_manager.so. " +
    "The script verifies both the local artifact and the deployed ProgramData bytes before initialization."
  );
  process.exit(1);
}
const EXPECTED_PROGRAM_SHA256 = process.env.EXPECTED_PROGRAM_SHA256.toLowerCase();

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "mainnet");

// ── Deployment parameters (runbook §1) ──────────────────────────────────────
// TWAP windows: production timing — the oracle only activates after the pool
// has held above floors for the full 24h longest window.
const SHORT_WINDOW = Number(process.env.SHORT_WINDOW || 2 * 60 * 60);
const MEDIUM_WINDOW = Number(process.env.MEDIUM_WINDOW || 6 * 60 * 60);
const LONG_WINDOW = Number(process.env.LONG_WINDOW || 24 * 60 * 60);

// Oracle security floors — env-required, no silent defaults for real money.
// MIN_LIQUIDITY_SHARES: pool shares; depends on seeding plan (share units are
// sqrt-scaled — compute from the intended seed amounts first, as devnet did).
// MIN_DEPTH_COLLATERAL_RAW: 9-decimal WSOL lamports of total pool depth.
if (!process.env.MIN_LIQUIDITY_SHARES || !process.env.MIN_DEPTH_COLLATERAL_RAW) {
  console.error(
    "MIN_LIQUIDITY_SHARES and MIN_DEPTH_COLLATERAL_RAW env required.\n" +
    "Size them to the capped-beta seeding plan: the oracle activates only\n" +
    "above these floors, so they must be reachable by the intended initial\n" +
    "liquidity yet large enough that manipulation cost is meaningful."
  );
  process.exit(1);
}
const MIN_LIQUIDITY = new anchor.BN(process.env.MIN_LIQUIDITY_SHARES);
const MIN_DEPTH_VALUE = new anchor.BN(process.env.MIN_DEPTH_COLLATERAL_RAW);

// Bootstrap debt caps (raw 8-decimal wsXMR units). Beta cap: low four figures
// USD of total wsXMR supply — e.g. at $400/XMR a $4000 cap is 10 wsXMR =
// 1000000000 raw. These are consulted ONLY while the endogenous oracle is
// inactive; they are the beta exposure limit, not a oracle price.
if (!process.env.BOOTSTRAP_GLOBAL_CAP_RAW || !process.env.BOOTSTRAP_VAULT_CAP_RAW) {
  console.error(
    "BOOTSTRAP_GLOBAL_CAP_RAW and BOOTSTRAP_VAULT_CAP_RAW env required\n" +
    "(raw 8-decimal wsXMR units — the capped-beta exposure limit)."
  );
  process.exit(1);
}
const BOOTSTRAP_GLOBAL_CAP = new anchor.BN(process.env.BOOTSTRAP_GLOBAL_CAP_RAW);
const BOOTSTRAP_VAULT_CAP = new anchor.BN(process.env.BOOTSTRAP_VAULT_CAP_RAW);

const conn = new anchor.web3.Connection(MAINNET_URL, "confirmed");

function loadKeypair(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}
const findPda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const SEED = {
  globalState: Buffer.from("global_state"),
  wsxmrMint: Buffer.from("wsxmr_mint"),
  programCollateral: Buffer.from("program_collateral"),
  solEscrow: Buffer.from("sol_escrow"),
  marketPool: Buffer.from("market_pool"),
  marketCollateralVault: Buffer.from("market_collateral_vault"),
  marketWsxmrVault: Buffer.from("market_wsxmr_vault"),
  coLpRequestEscrow: Buffer.from("co_lp_request_escrow"),
  vaultAllowlist: Buffer.from("vault_allowlist"),
};

async function confirm(sig, timeoutMs = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await conn.getSignatureStatuses([sig]);
    const v = st?.value?.[0];
    if (v?.err) throw new Error("tx failed: " + JSON.stringify(v.err));
    if (v?.confirmationStatus === "confirmed" || v?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error("confirmation timeout: " + sig);
}
async function sendAndConfirm(tx, signers) {
  const microLamports = Number(process.env.PRIORITY_FEE_MICROLAMPORTS || 1000);
  if (microLamports > 0 && !tx.instructions.some((ix) =>
    ix.programId.equals(ComputeBudgetProgram.programId) && ix.data?.[0] === 3
  )) tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  const sig = await conn.sendTransaction(tx, signers);
  await confirm(sig);
  return sig;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function elfPayload(programDataBytes, artifactLen = null) {
  // Upgradeable-loader ProgramData is a small bincode header followed by the
  // ELF bytes. The account can be larger than the active artifact when deployed
  // with --max-len or after a smaller upgrade; trailing slack is loader capacity,
  // not program code, and must not make the frozen-hash check fail on deploy day.
  const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  const off = programDataBytes.indexOf(magic, 8);
  if (off < 0) throw new Error("ProgramData account does not contain an ELF payload");
  if (artifactLen == null) return programDataBytes.subarray(off);
  if (programDataBytes.length < off + artifactLen) {
    throw new Error("ProgramData account is shorter than the local ELF artifact");
  }
  return programDataBytes.subarray(off, off + artifactLen);
}

async function main() {
  const admin = loadKeypair(
    process.env.ADMIN_KEY || `${process.env.HOME}/.config/solana/id.json`
  );
  console.log("cluster rpc:", MAINNET_URL);
  console.log("program:", PROGRAM_ID.toBase58());
  console.log("admin:", admin.publicKey.toBase58());
  const bal = await conn.getBalance(admin.publicKey);
  console.log("balance:", bal / LAMPORTS_PER_SOL, "SOL");
  if (bal < 0.5 * LAMPORTS_PER_SOL) {
    throw new Error("admin needs at least ~0.5 SOL for program-side rent + fees");
  }

  const idl = JSON.parse(
    fs.readFileSync(path.join(ROOT, "target/idl/wrapsynth_vault_manager.json"), "utf8")
  );
  if (idl.address !== PROGRAM_ID.toBase58()) {
    throw new Error(
      `stale IDL: idl.address ${idl.address} != program ${PROGRAM_ID.toBase58()} — rebuild with the correct declare_id! before deploying`
    );
  }
  const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
  const program = new anchor.Program(idl, provider);

  {
    const info = await conn.getAccountInfo(PROGRAM_ID);
    if (!info || !info.executable) {
      throw new Error(`vault-manager not deployed at ${PROGRAM_ID.toBase58()}`);
    }
    console.log("program executable confirmed, owner:", info.owner.toBase58());
  }

  // ── 1. Verify canonical WSOL collateral mint ─────────────────────────────
  const collateralMint = process.env.COLLATERAL_MINT
    ? new PublicKey(process.env.COLLATERAL_MINT)
    : NATIVE_WSOL;
  if (!collateralMint.equals(NATIVE_WSOL)) {
    console.log("WARNING: non-WSOL collateral override:", collateralMint.toBase58());
  }
  const mint = await getMint(conn, collateralMint, undefined, TOKEN_PROGRAM_ID);
  if (mint.decimals !== 9) throw new Error("collateral mint is not 9 decimals — refusing");
  if (mint.freezeAuthority) throw new Error("collateral mint has a freeze authority — refusing");
  console.log("collateral mint verified:", collateralMint.toBase58(), "(9 decimals, no freeze authority)");

  const globalState = findPda([SEED.globalState]);
  const wsxmrMint = findPda([SEED.wsxmrMint]);
  const programCollateralVault = findPda([SEED.programCollateral]);
  const solEscrow = findPda([SEED.solEscrow]);
  const marketPool = findPda([SEED.marketPool]);
  const marketCollateralVault = findPda([SEED.marketCollateralVault]);
  const marketWsxmrVault = findPda([SEED.marketWsxmrVault]);
  const colpRequestEscrow = findPda([SEED.coLpRequestEscrow]);
  const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const [programData] = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], BPF_UPGRADEABLE_LOADER);

  // M4: prove that the exact frozen production artifact is both the local
  // artifact and the artifact recorded in the deployed ProgramData account.
  // This catches the dangerous stale-target/deploy case before any state is
  // initialized, rather than relying on operator memory or file timestamps.
  {
    const pdInfo = await conn.getAccountInfo(programData, "confirmed");
    if (!pdInfo?.data?.length) throw new Error(`missing ProgramData account ${programData.toBase58()}`);
    const artifact = path.join(ROOT, "target/deploy/wrapsynth_vault_manager.so");
    const artifactBytes = fs.readFileSync(artifact);
    const deployedHash = sha256Hex(elfPayload(pdInfo.data, artifactBytes.length));
    const localHash = sha256Hex(artifactBytes);
    console.log("deployed program sha256:", deployedHash);
    console.log("local artifact sha256:  ", localHash);
    if (deployedHash !== EXPECTED_PROGRAM_SHA256) {
      throw new Error(`deployed sha256 mismatch: expected frozen production hash ${EXPECTED_PROGRAM_SHA256}`);
    }
    if (localHash !== EXPECTED_PROGRAM_SHA256) {
      throw new Error(`local target/deploy artifact is not the frozen production binary (got ${localHash})`);
    }
    const profile = await program.methods.buildProfile().accounts({ payer: admin.publicKey }).view();
    if (Number(profile) !== 1) {
      throw new Error(`deployed binary build profile is ${profile}; expected 1=production — refusing mainnet initialization`);
    }
    console.log("build profile verified: production");
  }

  // ── 2. Protocol initialize (also pre-funds sol_escrow rent floor) ───────
  let initializeTx = null;
  if (!(await conn.getAccountInfo(globalState))) {
    const builder = program.methods.initialize().accounts({
      authority: admin.publicKey,
      globalState,
      wsxmrMint,
      collateralMint,
      programCollateralVault,
      solEscrow,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      programData,
      systemProgram: SystemProgram.programId,
      rent: SYSVAR_RENT_PUBKEY,
    });
    initializeTx = await sendAndConfirm(await builder.transaction(), [admin]);
    console.log("initialized protocol:", initializeTx);
  } else {
    // M1: never blindly accept pre-existing state — a front-run initialize
    // would capture authority and/or substitute a hostile collateral mint.
    const existing = await program.account.globalState.fetch(globalState);
    if (!existing.authority.equals(admin.publicKey)) {
      throw new Error(
        `REFUSING to continue: existing GlobalState authority ${existing.authority.toBase58()} ` +
        `!= admin ${admin.publicKey.toBase58()} — possible front-run. Do NOT reuse this deployment.`
      );
    }
    if (!existing.collateralMint.equals(collateralMint)) {
      throw new Error(
        `REFUSING to continue: existing collateral mint ${existing.collateralMint.toBase58()} ` +
        `!= expected ${collateralMint.toBase58()} — possible front-run. Do NOT reuse this deployment.`
      );
    }
    console.log("protocol already initialized:", globalState.toBase58(),
      "(authority + collateral mint verified)");
  }

  // Verify the sol_escrow rent floor landed.
  {
    const rentMin = await conn.getMinimumBalanceForRentExemption(0);
    const escBal = await conn.getBalance(solEscrow);
    if (escBal < rentMin) {
      throw new Error(`sol_escrow underfunded: ${escBal} < ${rentMin} lamports — do NOT proceed`);
    }
    console.log(`sol_escrow rent floor verified: ${escBal} lamports`);
  }

  // ── 3. Endogenous market initialize ──────────────────────────────────────
  let initializeMarketTx = null;
  if (!(await conn.getAccountInfo(marketPool))) {
    const builder = program.methods
      .initializeMarket(SHORT_WINDOW, MEDIUM_WINDOW, LONG_WINDOW, MIN_LIQUIDITY, MIN_DEPTH_VALUE)
      .accounts({
        authority: admin.publicKey,
        globalState,
        marketPool,
        collateralMint,
        wsxmrMint,
        marketCollateralVault,
        marketWsxmrVault,
        colpRequestEscrow,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      });
    const tx = await builder.transaction();
    tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
    initializeMarketTx = await sendAndConfirm(tx, [admin]);
    console.log("initialized endogenous market:", initializeMarketTx);
  } else {
    console.log("market already initialized:", marketPool.toBase58());
  }

  // ── 4. Bootstrap debt caps (the capped-beta exposure limit) ─────────────
  let bootstrapCapsTx = null;
  const poolNow = await program.account.marketPool.fetch(marketPool);
  if (
    poolNow.bootstrapDebtCap.toString() !== BOOTSTRAP_GLOBAL_CAP.toString() ||
    poolNow.bootstrapVaultDebtCap.toString() !== BOOTSTRAP_VAULT_CAP.toString()
  ) {
    const builder = program.methods
      .setBootstrapDebtCaps(BOOTSTRAP_GLOBAL_CAP, BOOTSTRAP_VAULT_CAP)
      .accounts({ authority: admin.publicKey, globalState, marketPool });
    bootstrapCapsTx = await sendAndConfirm(await builder.transaction(), [admin]);
    console.log("configured bootstrap debt caps:", bootstrapCapsTx);
  } else {
    console.log("bootstrap debt caps already configured");
  }

  // ── 5. Beta governance roles and vault creator allowlist ────────────────
  // PAUSER is optional but strongly recommended: it can pause new mints without
  // holding any unpause/cap/governance power. BETA_VAULT_LPS is a comma-separated
  // list of LP pubkeys permitted to create the capped-beta vault set.
  const governanceTxs = {};
  if (process.env.PAUSER) {
    const pauser = new PublicKey(process.env.PAUSER);
    const tx = await program.methods.setPauser(pauser)
      .accounts({ authority: admin.publicKey, globalState })
      .transaction();
    governanceTxs.setPauser = await sendAndConfirm(tx, [admin]);
    console.log("configured pauser:", pauser.toBase58(), governanceTxs.setPauser);
  }
  governanceTxs.vaultAllowlist = {};
  for (const raw of (process.env.BETA_VAULT_LPS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const lp = new PublicKey(raw);
    const entry = findPda([SEED.vaultAllowlist, lp.toBuffer()]);
    const tx = await program.methods.setVaultAllowlist(lp, true)
      .accounts({
        authority: admin.publicKey,
        globalState,
        vaultAllowlistEntry: entry,
        systemProgram: SystemProgram.programId,
      })
      .transaction();
    governanceTxs.vaultAllowlist[lp.toBase58()] = await sendAndConfirm(tx, [admin]);
    console.log("allowlisted vault LP:", lp.toBase58());
  }

  // ── 6. Deployment config ─────────────────────────────────────────────────
  const config = {
    cluster: "mainnet-beta",
    rpc: MAINNET_URL,
    programId: PROGRAM_ID.toBase58(),
    deployerAuthority: admin.publicKey.toBase58(),
    globalState: globalState.toBase58(),
    wsxmrMint: wsxmrMint.toBase58(),
    collateralMint: collateralMint.toBase58(),
    collateralDecimals: 9,
    collateralKind: collateralMint.equals(NATIVE_WSOL)
      ? "Wrapped SOL (NATIVE_MINT, 9 decimals)"
      : "WARNING: non-WSOL collateral override",
    programCollateralVault: programCollateralVault.toBase58(),
    solEscrow: solEscrow.toBase58(),
    market: {
      pool: marketPool.toBase58(),
      collateralVault: marketCollateralVault.toBase58(),
      wsxmrVault: marketWsxmrVault.toBase58(),
      coLpRequestEscrow: colpRequestEscrow.toBase58(),
      twapWindowsSeconds: [SHORT_WINDOW, MEDIUM_WINDOW, LONG_WINDOW],
      minLiquidityShares: MIN_LIQUIDITY.toString(),
      minDepthCollateralRaw: MIN_DEPTH_VALUE.toString(),
      bootstrapDebtCapRaw: BOOTSTRAP_GLOBAL_CAP.toString(),
      bootstrapVaultDebtCapRaw: BOOTSTRAP_VAULT_CAP.toString(),
    },
    transactions: {
      initialize: initializeTx,
      initializeMarket: initializeMarketTx,
      bootstrapCaps: bootstrapCapsTx,
      governance: governanceTxs,
    },
    generatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, "mainnet-config.json");
  fs.writeFileSync(out, JSON.stringify(config, null, 2));
  console.log("\nwrote", out);

  console.log(`
NEXT STEPS (docs/MAINNET_BETA_RUNBOOK.md §3):
  1. Record the deployed binary sha256 in the runbook evidence.
  2. Smoke-verify initialize + market state above, then SAME DAY:
     - solana program set-upgrade-authority ${PROGRAM_ID.toBase58()} \\
         --new-upgrade-authority <SQUADS_MULTISIG> -u ${MAINNET_URL}
     - transfer_authority(GlobalState) → multisig, then accept_authority from the multisig.
  3. Fund + start the peg keeper (PEG_DRY_RUN=0) with both-side inventory
     BEFORE seeding pool liquidity — it is the oracle security model.
  4. Seed pool liquidity incl. ≥10% non-LP user-requested co-LP shares; hold
     above floors for the full 24h longest window before oracle activation.
  5. LP server: DEVNET_CONFIG=${out} MONERO_NETWORK=mainnet with dual
     monero-wallet-rpc — the startup gate will refuse unsafe configuration.
`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
