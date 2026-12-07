#!/usr/bin/env node
// devnet-setup.js — one-time devnet provisioning after `anchor deploy`.
//
//   DEVNET_URL=https://... node scripts/devnet-setup.js
//
// SPL-collateral/endogenous-market deployment. Creates (idempotently):
//   - a 6-decimal devnet collateral substitute mint (key persisted locally)
//   - protocol initialize (GlobalState, wsXMR mint, program collateral vault)
//   - the program-owned wsXMR/collateral market and risk-oracle configuration
// Writes devnet/devnet-config.json consumed by smoke tests, LP server, frontend.
"use strict";

const fs = require("fs");
const path = require("path");
const {
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createMint,
  getMint,
} = require("@solana/spl-token");
const anchor = require("@coral-xyz/anchor");
const L = require("./devnet-lib");

// Capped-beta deployment parameters. These are intentionally conservative but
// short enough for devnet operational iteration; production should use longer.
const SHORT_WINDOW = 2 * 60 * 60;
const MEDIUM_WINDOW = 6 * 60 * 60;
const LONG_WINDOW = 24 * 60 * 60;
// With the devnet seeding plan one balanced co-LP position is ~25.1m shares.
// Four independent vaults are required to cross the 80m floor while each stays
// under the 50% concentration cap. Units are pool shares, not token base units.
const MIN_LIQUIDITY = new anchor.BN("80000000");
// 50 collateral units of pool depth, in raw 6-decimal collateral units.
const MIN_DEPTH_VALUE = new anchor.BN("50000000");

async function main() {
  const admin = L.adminKeypair();
  const conn = L.conn;
  console.log("cluster rpc:", L.DEVNET_URL);
  console.log("admin:", admin.publicKey.toBase58());
  console.log(
    "balance:",
    (await conn.getBalance(admin.publicKey)) / LAMPORTS_PER_SOL,
    "SOL"
  );

  const program = L.loadProgram(admin);
  {
    const info = await conn.getAccountInfo(L.PROGRAM_ID);
    if (!info || !info.executable)
      throw new Error(
        `vault-manager not deployed at ${L.PROGRAM_ID.toBase58()}`
      );
  }

  // ── 1. Collateral substitute mint (6 decimals, clearly devnet-only) ──────
  // Use a dedicated legacy-SPL mint file; the older collateral-mint.json was a
  // Token-2022 experiment and is intentionally not reused for this deployment.
  const mintFile = path.join(L.KEY_DIR, "collateral-mint-spl.json");
  const collateralKp = fs.existsSync(mintFile)
    ? L.loadKeypair(mintFile)
    : L.keypairOrNew("collateral-mint-spl.json");
  const collateralMint = collateralKp.publicKey;
  let collateralMintTx = null;
  const mintInfo = await conn.getAccountInfo(collateralMint);
  if (!mintInfo) {
    collateralMintTx = await createMint(
      conn,
      admin,
      admin.publicKey,
      null,
      6,
      collateralKp,
      undefined,
      TOKEN_PROGRAM_ID
    );
    console.log(
      "created devnet collateral mint:",
      collateralMint.toBase58(),
      collateralMintTx
    );
  } else {
    const mint = await getMint(
      conn,
      collateralMint,
      undefined,
      TOKEN_PROGRAM_ID
    );
    if (mint.decimals !== 6)
      throw new Error("collateral mint exists but is not 6 decimals");
    if (!mint.mintAuthority || !mint.mintAuthority.equals(admin.publicKey)) {
      throw new Error(
        "collateral mint exists but admin is not its mint authority"
      );
    }
    console.log(
      "using existing devnet collateral mint:",
      collateralMint.toBase58()
    );
  }

  const globalState = L.findPda([L.GLOBAL_STATE_SEED]);
  const wsxmrMint = L.findPda([L.WSXMR_MINT_SEED]);
  const programCollateralVault = L.findPda([L.PROGRAM_COLLATERAL_SEED]);
  const marketPool = L.findPda([L.MARKET_POOL_SEED]);
  const marketCollateralVault = L.findPda([L.MARKET_COLLATERAL_VAULT_SEED]);
  const marketWsxmrVault = L.findPda([L.MARKET_WSXMR_VAULT_SEED]);
  const colpRequestEscrow = L.findPda([L.CO_LP_REQUEST_ESCROW_SEED]);

  // ── 2. Protocol initialize ───────────────────────────────────────────────
  let initializeTx = null;
  if (!(await conn.getAccountInfo(globalState))) {
    initializeTx = await L.rpcIx(
      program.methods.initialize().accounts({
        authority: admin.publicKey,
        globalState,
        wsxmrMint,
        collateralMint,
        programCollateralVault,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      }),
      [],
      admin
    );
    console.log("initialized protocol:", initializeTx);
  } else {
    console.log("protocol already initialized:", globalState.toBase58());
  }

  // ── 3. Endogenous market initialize ──────────────────────────────────────
  let initializeMarketTx = null;
  if (!(await conn.getAccountInfo(marketPool))) {
    const builder = program.methods
      .initializeMarket(
        SHORT_WINDOW,
        MEDIUM_WINDOW,
        LONG_WINDOW,
        MIN_LIQUIDITY,
        MIN_DEPTH_VALUE
      )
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
    tx.instructions.unshift(
      anchor.web3.ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })
    );
    initializeMarketTx = await L.sendAndConfirm(tx, [admin]);
    console.log("initialized endogenous market:", initializeMarketTx);
  } else {
    console.log("market already initialized:", marketPool.toBase58());
  }

  // ── 4. Bootstrap debt caps ───────────────────────────────────────────────
  // Static-fallback minting is disabled while these are zero. Configure the
  // capped beta exposure immediately after market initialization; once the
  // endogenous oracle activates these caps are no longer consulted.
  const BOOTSTRAP_GLOBAL_CAP = new anchor.BN("2500000000"); // 25 wsXMR raw
  const BOOTSTRAP_VAULT_CAP = new anchor.BN("500000000"); // 5 wsXMR raw
  let bootstrapCapsTx = null;
  const poolNow = await program.account.marketPool.fetch(marketPool);
  if (
    poolNow.bootstrapDebtCap.toString() !== BOOTSTRAP_GLOBAL_CAP.toString() ||
    poolNow.bootstrapVaultDebtCap.toString() !== BOOTSTRAP_VAULT_CAP.toString()
  ) {
    bootstrapCapsTx = await L.rpcIx(
      program.methods
        .setBootstrapDebtCaps(BOOTSTRAP_GLOBAL_CAP, BOOTSTRAP_VAULT_CAP)
        .accounts({
          authority: admin.publicKey,
          globalState,
          marketPool,
        }),
      [],
      admin
    );
    console.log("configured bootstrap debt caps:", bootstrapCapsTx);
  } else {
    console.log("bootstrap debt caps already configured");
  }

  // ── 5. Deployment manifest/config ────────────────────────────────────────
  const config = {
    cluster: "devnet",
    rpc: L.DEVNET_URL,
    programId: L.PROGRAM_ID.toBase58(),
    deployerAuthority: admin.publicKey.toBase58(),
    globalState: globalState.toBase58(),
    wsxmrMint: wsxmrMint.toBase58(),
    collateralMint: collateralMint.toBase58(),
    collateralDecimals: 6,
    collateralKind:
      "devnet USDC substitute — locally created test mint, no real value",
    collateralMintAuthority: admin.publicKey.toBase58(),
    programCollateralVault: programCollateralVault.toBase58(),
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
      circularityNote:
        "protocol co-LP depth counts toward activation by design; independent manipulation resistance is limited in capped beta",
    },
    seeds: {
      globalState: "global_state",
      wsxmrMint: "wsxmr_mint",
      programCollateral: "program_collateral",
      vault: "vault",
      vaultCollateral: "vault_collateral",
      pendingReturns: "pending_returns",
      mintRequest: "mint_request",
      burnRequest: "burn_request",
      auction: "auction",
      auctionBond: "auction_bond",
      marketPool: "market_pool",
      marketCollateralVault: "market_collateral_vault",
      marketWsxmrVault: "market_wsxmr_vault",
      coLpRequestEscrow: "co_lp_request_escrow",
      coLpPosition: "co_lp_position",
      coLpRequest: "co_lp_request",
    },
    transactions: {
      collateralMint: collateralMintTx,
      initialize: initializeTx,
      initializeMarket: initializeMarketTx,
      bootstrapCaps: bootstrapCapsTx,
    },
    generatedAt: new Date().toISOString(),
  };
  const out = path.join(L.KEY_DIR, "devnet-config.json");
  fs.mkdirSync(L.KEY_DIR, { recursive: true });
  fs.writeFileSync(out, JSON.stringify(config, null, 2));
  console.log("\nwrote", out);
  console.log(JSON.stringify({ ...config, transactions: undefined }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
