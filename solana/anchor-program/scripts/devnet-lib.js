// devnet-lib.js — shared helpers for devnet deployment/setup/refresher.
"use strict";

const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, SystemProgram, ComputeBudgetProgram } = require("@solana/web3.js");
const crypto = require("crypto");
const anchor = require("@coral-xyz/anchor");

const DEVNET_URL = process.env.DEVNET_URL || "https://api.devnet.solana.com";
const ROOT = path.join(__dirname, "..");
const KEY_DIR = path.join(ROOT, "devnet");

// The program id is part of the frozen build artifact, not a mutable script
// constant: fresh devnet deployments use a freshly generated deploy keypair.
const PROGRAM_ID = new PublicKey(
  process.env.WRAPSYNTH_PROGRAM_ID ||
    JSON.parse(fs.readFileSync(path.join(ROOT, "target/idl/wrapsynth_vault_manager.json"), "utf8")).address
); // wrapsynth_vault_manager
const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const TOKEN_PROGRAM = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);

const GLOBAL_STATE_SEED = Buffer.from("global_state");
const WSXMR_MINT_SEED = Buffer.from("wsxmr_mint");
const PROGRAM_COLLATERAL_SEED = Buffer.from("program_collateral");
const VAULT_SEED = Buffer.from("vault");
const VAULT_COLLATERAL_SEED = Buffer.from("vault_collateral");
const PENDING_RETURNS_SEED = Buffer.from("pending_returns");
const MINT_REQUEST_SEED = Buffer.from("mint_request");
const BURN_REQUEST_SEED = Buffer.from("burn_request");
const SOL_ESCROW_SEED = Buffer.from("sol_escrow");
const AUCTION_SEED = Buffer.from("auction");
const AUCTION_BOND_SEED = Buffer.from("auction_bond");
const MARKET_POOL_SEED = Buffer.from("market_pool");
const MARKET_COLLATERAL_VAULT_SEED = Buffer.from("market_collateral_vault");
const MARKET_WSXMR_VAULT_SEED = Buffer.from("market_wsxmr_vault");
const CO_LP_POSITION_SEED = Buffer.from("co_lp_position");
const CO_LP_REQUEST_SEED = Buffer.from("co_lp_request");
const CO_LP_REQUEST_ESCROW_SEED = Buffer.from("co_lp_request_escrow");
const VAULT_ALLOWLIST_SEED = Buffer.from("vault_allowlist");

const findPda = (seeds, pid = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync(seeds, pid)[0];

const conn = new Connection(DEVNET_URL, "confirmed");
// Some RPC providers (Alchemy free tier) reject getProgramAccounts — re-route
// those calls to the public devnet RPC with retries when the primary isn't it.
if (!DEVNET_URL.includes("api.devnet.solana.com")) {
  const gpaConn = new Connection(
    process.env.GPA_URL || "https://api.devnet.solana.com",
    "confirmed"
  );
  const gpa = gpaConn.getProgramAccounts.bind(gpaConn);
  conn.getProgramAccounts = async (...args) => {
    let last;
    for (let i = 0; i < 12; i++) {
      try {
        return await gpa(...args);
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
    throw last;
  };
}

function loadKeypair(file) {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8")))
  );
}
function saveKeypair(file, kp) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
}
/** Load a keypair if it exists, otherwise generate + persist. */
function keypairOrNew(file) {
  const p = path.join(KEY_DIR, file);
  if (fs.existsSync(p)) return loadKeypair(p);
  const kp = Keypair.generate();
  saveKeypair(p, kp);
  return kp;
}

function adminKeypair() {
  return loadKeypair(
    process.env.ADMIN_KEY || `${process.env.HOME}/.config/solana/id.json`
  );
}

function makeProvider(payer) {
  return new anchor.AnchorProvider(conn, new anchor.Wallet(payer), {
    commitment: "confirmed",
  });
}

function loadProgram(payer) {
  const idl = JSON.parse(
    fs.readFileSync(
      path.join(ROOT, "target/idl/wrapsynth_vault_manager.json"),
      "utf8"
    )
  );
  return new anchor.Program(idl, makeProvider(payer));
}

/** HTTP-poll confirmation — avoids ws subs that die under devnet 429s. */
async function confirm(sig, timeoutMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await conn.getSignatureStatuses([sig]);
    const v = st?.value?.[0];
    if (v?.err) throw new Error("tx failed: " + JSON.stringify(v.err));
    if (
      v?.confirmationStatus === "confirmed" ||
      v?.confirmationStatus === "finalized"
    )
      return;
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error("confirmation timeout: " + sig);
}

function newRequestNonce() {
  return BigInt("0x" + crypto.randomBytes(8).toString("hex")) || 1n;
}

function priorityFeeIx() {
  const microLamports = Number(process.env.PRIORITY_FEE_MICROLAMPORTS || 1000);
  return microLamports > 0 ? ComputeBudgetProgram.setComputeUnitPrice({ microLamports }) : null;
}

/** Send + confirm via HTTP polling (429-safe), with a configurable priority fee. */
async function sendAndConfirm(tx, signers) {
  const ix = priorityFeeIx();
  if (ix && !tx.instructions.some((x) => x.programId.equals(ComputeBudgetProgram.programId) && x.data?.[0] === 3))
    tx.instructions.unshift(ix);
  const sig = await conn.sendTransaction(tx, signers);
  await confirm(sig);
  return sig;
}

/** Anchor .transaction() + HTTP send/confirm — no websocket path. Paced to
 * stay inside the public devnet RPC's per-IP rate budget. */
async function rpcIx(builder, signers, payer) {
  const tx = await builder.transaction();
  const sig = await sendAndConfirm(tx, [payer, ...signers]);
  await new Promise((r) => setTimeout(r, 2000));
  return sig;
}


/** Idempotently allowlist one LP key for capped-beta vault creation. */
async function ensureVaultAllowlist(program, admin, lp) {
  const entry = findPda([VAULT_ALLOWLIST_SEED, lp.toBuffer()]);
  let allowed = false;
  try {
    allowed = !!(await program.account.vaultAllowlistEntry.fetch(entry)).allowed;
  } catch {}
  if (allowed) return null;
  const tx = await program.methods
    .setVaultAllowlist(lp, true)
    .accounts({
      authority: admin.publicKey,
      globalState: findPda([GLOBAL_STATE_SEED]),
      vaultAllowlistEntry: entry,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  return sendAndConfirm(tx, [admin]);
}

// ─── WSOL (NATIVE_MINT) helpers ──────────────────────────────────────────
// Collateral is canonical 9-decimal Wrapped SOL. There is no mint authority,
// so scripts fund collateral by moving native SOL into the target ATA and
// calling SyncNative — the exact inverse of the old test-mint mintTo.
const { NATIVE_MINT } = require("@solana/spl-token");

/** Instructions to create `owner`'s WSOL ATA (idempotent, payer-funded),
 * transfer `lamports` of native SOL from `payer` into it, and SyncNative. */
function wrapFundingIxs(payer, owner, lamports) {
  const {
    getAssociatedTokenAddressSync,
    createAssociatedTokenAccountIdempotentInstruction,
    createSyncNativeInstruction,
    TOKEN_PROGRAM_ID,
  } = require("@solana/spl-token");
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner, true, TOKEN_PROGRAM_ID);
  return [
    createAssociatedTokenAccountIdempotentInstruction(
      payer, ata, owner, NATIVE_MINT, TOKEN_PROGRAM_ID
    ),
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: ata, lamports }),
    createSyncNativeInstruction(ata, TOKEN_PROGRAM_ID),
  ];
}

module.exports = {
  DEVNET_URL,
  ROOT,
  KEY_DIR,
  PROGRAM_ID,
  TOKEN_2022,
  TOKEN_PROGRAM,
  GLOBAL_STATE_SEED,
  WSXMR_MINT_SEED,
  PROGRAM_COLLATERAL_SEED,
  VAULT_SEED,
  VAULT_COLLATERAL_SEED,
  PENDING_RETURNS_SEED,
  MINT_REQUEST_SEED,
  BURN_REQUEST_SEED,
  SOL_ESCROW_SEED,
  AUCTION_SEED,
  AUCTION_BOND_SEED,
  MARKET_POOL_SEED,
  MARKET_COLLATERAL_VAULT_SEED,
  MARKET_WSXMR_VAULT_SEED,
  CO_LP_POSITION_SEED,
  CO_LP_REQUEST_SEED,
  CO_LP_REQUEST_ESCROW_SEED,
  VAULT_ALLOWLIST_SEED,
  findPda,
  newRequestNonce,
  ensureVaultAllowlist,
  conn,
  loadKeypair,
  saveKeypair,
  keypairOrNew,
  adminKeypair,
  makeProvider,
  loadProgram,
  confirm,
  sendAndConfirm,
  rpcIx,
  NATIVE_MINT,
  wrapFundingIxs,
};
