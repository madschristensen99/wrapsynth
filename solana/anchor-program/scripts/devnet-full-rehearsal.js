#!/usr/bin/env node
// devnet-full-rehearsal.js — resumable REAL-TIME rehearsal of production-timing
// paths on devnet: mint-timeout abandonment, endogenous pump → vault becomes
// kickable → bonded kick → grace → open auction → self-bid → settlement.
//
// Resumable: state in devnet/rehearsal-state.json; safe to re-run any time.
// Run: nohup node scripts/devnet-full-rehearsal.js --loop > rehearsal.log 2>&1 &
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execSync } = require("child_process");
const {
  PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction, getAssociatedTokenAddressSync,
  createTransferInstruction, getAccount,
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

// REHEARSAL_RUN_ID lets a hardened-deployment soak rerun the multi-day path
// without overwriting evidence/state from an earlier program build.
const RUN_ID = process.env.REHEARSAL_RUN_ID || "";
const KEY_PREFIX = RUN_ID ? `rehearsal-${RUN_ID}` : "rehearsal";
const LP_KEY_FILE = `${KEY_PREFIX}-lp.json`;
const USER_KEY_FILE = `${KEY_PREFIX}-user.json`;
const STATE_FILE = process.env.REHEARSAL_STATE_FILE || path.join(
  L.KEY_DIR,
  RUN_ID ? `rehearsal-state-${RUN_ID}.json` : "rehearsal-state.json"
);
const EVIDENCE_FILE = process.env.REHEARSAL_EVIDENCE_FILE || path.join(
  L.KEY_DIR,
  RUN_ID ? `devnet-rehearsal-evidence-${RUN_ID}.json` : "devnet-rehearsal-evidence.json"
);
const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))
  : { phase: "setup", transactions: {}, log: [] };
if (state.programId !== cfg.programId) {
  if (fs.existsSync(STATE_FILE)) {
    const backup = STATE_FILE.replace(/\.json$/, `.${Date.now()}.pre-${cfg.programId.slice(0, 4)}.json`);
    fs.copyFileSync(STATE_FILE, backup);
    console.log("archived incompatible rehearsal state:", backup);
  }
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, { phase: "setup", transactions: {}, log: [], programId: cfg.programId });
}
function save() {
  state.programId = cfg.programId;
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(state, null, 1));
}
function mark(phase, extra) {
  state.phase = phase;
  state.log.push({ at: new Date().toISOString(), phase, ...(extra || {}) });
  save();
  console.log(`[phase] -> ${phase}`, extra ? JSON.stringify(extra) : "");
}

const globalState = new PublicKey(cfg.globalState);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const collateralMint = new PublicKey(cfg.collateralMint);
const programCollateralVault = new PublicKey(cfg.programCollateralVault);
const marketPool = new PublicKey(cfg.market.pool);
const marketCollateralVault = new PublicKey(cfg.market.collateralVault);
const marketWsxmrVault = new PublicKey(cfg.market.wsxmrVault);
const WSXMR_UNIT = 100_000_000n;
const COLLATERAL_UNIT = 1_000_000_000n; // 1 SOL in lamports (9-decimal WSOL)
const CU = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

const wsAta = (o) => getAssociatedTokenAddressSync(wsxmrMint, o, true, TOKEN_2022_PROGRAM_ID);
const collAta = (o) => getAssociatedTokenAddressSync(collateralMint, o, true, TOKEN_PROGRAM_ID);
const vaultOf = (o) => L.findPda([L.VAULT_SEED, o.toBuffer()]);
const vaultEscrowOf = (v) => L.findPda([L.VAULT_COLLATERAL_SEED, v.toBuffer()]);
const pendingOf = (o) => L.findPda([L.PENDING_RETURNS_SEED, o.toBuffer()]);
const auctionOf = (v) => L.findPda([L.AUCTION_SEED, v.toBuffer()]);
const bondEscrowOf = (v) => L.findPda([L.AUCTION_BOND_SEED, v.toBuffer()]);
const pendingReturnsPdaOf = (owner) => L.findPda([Buffer.from("pending_returns"), owner.toBuffer()]);
const send = L.sendAndConfirm;
const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };

function makeSecret() {
  const secret = crypto.randomBytes(32);
  secret[31] &= 0x0f;
  return { secret, commitment: commitmentOf(secret), pubKey: pubKeyOf(secret) };
}
// ed25519 helpers — exact replicas from devnet-smoke.js
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leScalar = (x) => {
  let v = 0n;
  for (let i = 0; i < 32; i++) v |= BigInt(x[i]) << BigInt(i * 8);
  return v % ED25519_L;
};
function pubKeyOf(secret) {
  return Buffer.from(Point.BASE.multiply(leScalar(secret)).toRawBytes());
}
function commitmentOf(secret) { return Buffer.from(keccak_256(pubKeyOf(secret))); }
const mintRequestId = (initiator, vault, xmrAmt, commitment, n) =>
  Buffer.from(keccak_256(Buffer.concat([
    initiator.toBuffer(), vault.toBuffer(), le64(xmrAmt), commitment, le64(n),
  ])));

async function txrec(name, tx, signers, payer = admin) {
  const sig = await send(tx, [payer, ...signers]);
  state.transactions[name] = sig;
  save();
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
async function rpc(name, builder, signers, payer = admin) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  return txrec(name, tx, signers, payer);
}
async function createAtas(owner) {
  const tx = new Transaction();
  for (const [ata, mint, tp] of [
    [wsAta(owner), wsxmrMint, TOKEN_2022_PROGRAM_ID],
    [collAta(owner), collateralMint, TOKEN_PROGRAM_ID],
  ]) {
    if (!(await conn.getAccountInfo(ata)))
      tx.add(createAssociatedTokenAccountInstruction(admin.publicKey, ata, owner, mint, tp, ASSOCIATED_TOKEN_PROGRAM_ID));
  }
  if (tx.instructions.length) await send(tx, [admin]);
}
async function nonce() {
  return L.newRequestNonce();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function operatorCollateralBalance() {
  await createAtas(admin.publicKey);
  return BigInt((await getAccount(conn, collAta(admin.publicKey), undefined, TOKEN_PROGRAM_ID)).amount.toString());
}
async function transferOperatorCollateral(destinationOwner, amount) {
  if (amount <= 0n) return;
  // WSOL has no mint authority: wrap the operator's native SOL directly into
  // the destination owner's ATA (create idempotent + transfer + SyncNative).
  await send(new Transaction().add(
    ...L.wrapFundingIxs(admin.publicKey, destinationOwner, BigInt(amount))
  ), [admin]);
}

// ─── phases ──────────────────────────────────────────────────────────────────

async function phaseSetup() {
  const lp = L.keypairOrNew(LP_KEY_FILE);
  const user = L.keypairOrNew(USER_KEY_FILE);
  console.log("lp:", lp.publicKey.toBase58(), "user:", user.publicKey.toBase58());
  for (const kp of [lp, user]) {
    if ((await conn.getBalance(kp.publicKey)) < 0.08 * LAMPORTS_PER_SOL)
      await send(new Transaction().add(SystemProgram.transfer({
        fromPubkey: admin.publicKey, toPubkey: kp.publicKey, lamports: 0.12 * LAMPORTS_PER_SOL,
      })), [admin]);
    await createAtas(kp.publicKey);
    if (!(await conn.getAccountInfo(pendingOf(kp.publicKey))))
      await rpc(`init_pending`, program.methods.initializePendingReturns().accounts({
        owner: kp.publicKey, pendingReturns: pendingOf(kp.publicKey), systemProgram: SystemProgram.programId,
      }), [kp], kp);
  }
  // The rehearsal operator is deliberately not the collateral mint authority or
  // program upgrade authority. Pre-fund its collateral ATA locally, then let it
  // distribute valueless devnet collateral to the rehearsal LP.
  const lpCollBal = BigInt((await getAccount(conn, collAta(lp.publicKey), undefined, TOKEN_PROGRAM_ID)).amount.toString());
  const lpNeed = 24n * COLLATERAL_UNIT;
  if (lpCollBal < lpNeed) await transferOperatorCollateral(lp.publicKey, lpNeed - lpCollBal);

  const vault = vaultOf(lp.publicKey);
  if (!(await conn.getAccountInfo(vault))) {
    await L.ensureVaultAllowlist(program, admin, lp.publicKey);
    await rpc("create_vault", program.methods.createVault().accounts({
      lp: lp.publicKey, vault, globalState,
      vaultAllowlistEntry: L.findPda([L.VAULT_ALLOWLIST_SEED, lp.publicKey.toBuffer()]), collateralMint,
      vaultCollateralEscrow: vaultEscrowOf(vault), collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [lp]);
    await rpc("set_threshold", program.methods.setThreshold(new BN("15000000000")).accounts({ lp: lp.publicKey, vault }), [lp]);
    await rpc("set_mint_timeout", program.methods.setMintTimeout(new BN(1800)).accounts({ lp: lp.publicKey, vault }), [lp]).catch(e => console.log("setMintTimeout err (continuing):", e.message.slice(0,120)));
  }
  const v0 = await program.account.vault.fetch(vault);
  if (BigInt(v0.collateralAmount.toString()) < 20n * COLLATERAL_UNIT) {
    await rpc("deposit_collateral", program.methods.depositCollateral(new BN((20n * COLLATERAL_UNIT).toString())).accounts({
      kickerPendingReturns: null,
    programCollateralPool: null,
      lp: lp.publicKey, vault, globalState, marketPool, collateralMint,
      lpCollateralAta: collAta(lp.publicKey), vaultCollateralEscrow: vaultEscrowOf(vault),
      auction: null, bondEscrow: null, collateralTokenProgram: TOKEN_PROGRAM_ID,
    }), [lp]);
  }
  state.vault = vault.toBase58();
  state.lp = lp.publicKey.toBase58();
  state.user = user.publicKey.toBase58();
  mark("mint");
}

async function phaseMint() {
  const lp = L.loadKeypair(path.join(L.KEY_DIR, LP_KEY_FILE));
  const user = L.loadKeypair(path.join(L.KEY_DIR, USER_KEY_FILE));
  const vault = new PublicKey(state.vault);
  // 1 wsXMR full mint (debt for the auction); 2000 units collateral backing.
  const n = await nonce();
  const sec = makeSecret(), lpSec = makeSecret();
  const xmrAmount = WSXMR_UNIT * 10_000n;
  const id = mintRequestId(user.publicKey, vault, xmrAmount, sec.commitment, n);
  const req = L.findPda([L.MINT_REQUEST_SEED, user.publicKey.toBuffer(), id]);
  await rpc("mint_initiate", program.methods.initiateMint(
    new BN(xmrAmount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey), Array.from(id), 1000, new BN('18446744073709551615')
  ).accounts({
    initiator: user.publicKey, recipient: user.publicKey, vault, globalState, marketPool,
    mintRequest: req, griefingEscrow: L.findPda([L.SOL_ESCROW_SEED]),
    initiatorPendingReturns: pendingOf(user.publicKey), systemProgram: SystemProgram.programId,
  }), [user]);
  await rpc("mint_provide_lp_key", program.methods.provideLpKey(
    Array.from(lpSec.pubKey), Array.from(lpSec.pubKey), Array.from(lpSec.commitment)
  ).accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }), [lp]);
  await rpc("mint_set_ready", program.methods.setMintReady().accounts({
    lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req,
  }), [lp]);
  await rpc("mint_reveal_secret", program.methods.revealSecret(Array.from(sec.secret)).accounts({
    caller: user.publicKey, mintRequest: req,
  }), [user]);
  await rpc("mint_finalize", program.methods.finalizeMint().accounts({
    caller: user.publicKey, vault, globalState, mintRequest: req, wsxmrMint,
    recipientWsxmrAta: wsAta(user.publicKey), lpWsxmrAta: wsAta(lp.publicKey),
    pendingReturns: pendingOf(user.publicKey), collateralMint,
    vaultCollateralEscrow: vaultEscrowOf(vault), collateralEscrow: programCollateralVault,
    collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [user]);
  state.mintedWsxmr = WSXMR_UNIT.toString();

  // Abandoned mint for the timeout path: initiate, never provide key.
  const n2 = await nonce();
  const sec2 = makeSecret();
  const xmrSmall = WSXMR_UNIT * 2_000n; // 0.2 wsxmr — fits remaining capacity
  const id2 = mintRequestId(user.publicKey, vault, xmrSmall, sec2.commitment, n2);
  const req2 = L.findPda([L.MINT_REQUEST_SEED, user.publicKey.toBuffer(), id2]);
  await rpc("abandon_mint_initiate", program.methods.initiateMint(
    new BN(xmrSmall.toString()), Array.from(sec2.commitment), Array.from(sec2.pubKey), Array.from(id2), 1000, new BN('18446744073709551615')
  ).accounts({
    initiator: user.publicKey, recipient: user.publicKey, vault, globalState, marketPool,
    mintRequest: req2, griefingEscrow: L.findPda([L.SOL_ESCROW_SEED]),
    initiatorPendingReturns: pendingOf(user.publicKey), systemProgram: SystemProgram.programId,
  }), [user]);
  state.abandonedMint = req2.toBase58();
  state.abandonedAt = Date.now();
  mark("timeout_wait");
}

async function phaseTimeoutWait() {
  // Mint timeout is configured 1800s; permissionless cancel afterwards.
  const elapsed = (Date.now() - state.abandonedAt) / 1000;
  if (elapsed < 1900) {
    console.log(`waiting for abandon timeout: ${Math.floor(elapsed)}/1900s`);
    return false;
  }
  const req2 = new PublicKey(state.abandonedMint);
  const user = L.loadKeypair(path.join(L.KEY_DIR, USER_KEY_FILE));
  const vault = new PublicKey(state.vault);
  // cancel_mint is permissionless once clock >= request.timeout.
  const lp = L.loadKeypair(path.join(L.KEY_DIR, LP_KEY_FILE));
  const r = await program.methods.cancelMint().accounts({
    caller: admin.publicKey, vault, globalState, marketPool, mintRequest: req2,
    initiatorReturns: pendingOf(user.publicKey),
    wsxmrMint, recipientWsxmrAta: wsAta(user.publicKey),
    lpWsxmrAta: wsAta(lp.publicKey),
    collateralMint, vaultCollateralEscrow: vaultEscrowOf(vault),
    collateralEscrow: programCollateralVault,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }).transaction().catch((e) => { throw new Error("cancelMint build: " + e.message.slice(0,150)); });
  await txrec("abandon_mint_timeout_cancel", r, []);
  state.checks = state.checks || {};
  state.checks.mint_timeout_path = "executed";
  mark("pump");
}

async function phasePump() {
  // A live peg keeper will correctly fight the manipulated price. For the
  // liquidation rehearsal only, the VPS wrapper can explicitly pause it here;
  // normal operation resumes after the auction proof completes.
  if (process.env.STOP_PEG_BEFORE_PUMP === "1") {
    try {
      execSync("pm2 stop peg-solana-devnet", { stdio: "pipe" });
      console.log("paused peg-solana-devnet for liquidation rehearsal");
    } catch (e) {
      console.log("pm2 peg pause failed (continuing):", (e.message || "").slice(0, 120));
    }
  }
  // Push spot ~5x by buying wsXMR with collateral. Single large swap; devnet
  // has no arbitrageurs so no defense re-buys needed.
  const pool = await program.account.marketPool.fetch(marketPool);
  const C = BigInt(pool.collateralReserve.toString());
  const input = C * 4n; // approximately 25x price on the constant-product curve
  await createAtas(admin.publicKey);
  {
    const pumpTx = await program.methods.swap(true, new BN(input.toString()), new BN(1)).accounts({
      user: admin.publicKey, globalState, marketPool, collateralMint, wsxmrMint,
      marketCollateralVault, marketWsxmrVault,
      userCollateralAta: collAta(admin.publicKey), userWsxmrAta: wsAta(admin.publicKey),
      collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
    }).transaction();
    // Wrap the full pump input (less any WSOL already held) into the ATA in-tx.
    let existing = 0n;
    try { existing = BigInt((await getAccount(conn, collAta(admin.publicKey), undefined, TOKEN_PROGRAM_ID)).amount.toString()); } catch {}
    pumpTx.instructions.unshift(...L.wrapFundingIxs(admin.publicKey, admin.publicKey, input > existing ? input - existing : 0n));
    await txrec("pump_swap", pumpTx, []);
  }
  const pool2 = await program.account.marketPool.fetch(marketPool);
  const spotBefore = Number(C) / Number(pool.wsxmrReserve.toString());
  const spotAfter = Number(pool2.collateralReserve.toString()) / Number(pool2.wsxmrReserve.toString());
  console.log(`spot ${spotBefore.toFixed(1)} -> ${spotAfter.toFixed(1)} (${(spotAfter / spotBefore).toFixed(2)}x)`);
  state.pump = { spotBefore, spotAfter, ratio: spotAfter / spotBefore, at: new Date().toISOString() };
  state.pumpAt = Date.now();
  mark("hold");
}

async function phaseHold() {
  // The 24h TWAP must absorb the pumped price. Try a kick every 30 min from t+4h;
  // the program's own endogenous check decides readiness.
  const elapsedH = (Date.now() - state.pumpAt) / 3_600_000;
  console.log(`holding pump: ${elapsedH.toFixed(1)}h elapsed`);
  if (elapsedH < 4) return false;
  const lp = L.loadKeypair(path.join(L.KEY_DIR, LP_KEY_FILE));
  const vault = new PublicKey(state.vault);
  try {
  {
    // Kick bond is escrowed in WSOL — wrap a small buffer into the kicker ATA.
    let existing = 0n;
    try { existing = BigInt((await getAccount(conn, collAta(admin.publicKey), undefined, TOKEN_PROGRAM_ID)).amount.toString()); } catch {}
    const bondTarget = 600_000_000n; // 0.6 SOL covers 2% backing bond on rehearsal vault sizes
    if (existing < bondTarget) {
      await send(new Transaction().add(
        ...L.wrapFundingIxs(admin.publicKey, admin.publicKey, bondTarget - existing)
      ), [admin]);
    }
  }
    await rpc("kick", program.methods.kick().accounts({
      kicker: admin.publicKey, vault, auction: auctionOf(vault), collateralMint,
      kickerCollateralAta: collAta(admin.publicKey),
      kickerPendingReturns: pendingReturnsPdaOf(admin.publicKey),
      bondEscrow: bondEscrowOf(vault),
      globalState, marketPool, collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), []);
    mark("await_open", { kickAfterHours: elapsedH });
    return true;
  } catch (e) {
    const msg = e.message || "";
    if (msg.includes("VaultHealthyEndogenous")) {
      console.log("vault still healthy at endogenous terms — keep holding");
      return false;
    }
    throw e;
  }
}

async function phaseAwaitOpen() {
  const vault = new PublicKey(state.vault);
  const auction = await program.account.auction.fetch(auctionOf(vault));
  const now = Math.floor(Date.now() / 1000);
  const openAt = Number(auction.kickTime.toString()) + 3600 + 1800;
  if (now < openAt) {
    console.log(`auction opens in ${openAt - now}s`);
    return false;
  }
  await rpc("open_auction", program.methods.openAuction().accounts({
    caller: admin.publicKey, vault, auction: auctionOf(vault),
  }), []);
  mark("bid");
}

async function phaseBid() {
  const vault = new PublicKey(state.vault);
  const user = L.loadKeypair(path.join(L.KEY_DIR, USER_KEY_FILE));
  const v = await program.account.vault.fetch(vault);
  const g = await program.account.globalState.fetch(globalState);
  const idx = BigInt(g.globalDebtIndex.toString());
  const auctionDebt = (BigInt(v.normalizedDebt.toString()) * idx) / 10n ** 18n -
    BigInt(v.abandonedBurnDebt?.toString() || "0");
  const debt = auctionDebt + 10n;
  // Fund bidder (admin) with the user's wsXMR if needed.
  const adminBal = (await getAccount(conn, wsAta(admin.publicKey), undefined, TOKEN_2022_PROGRAM_ID)).amount;
  if (adminBal < debt) {
    const need = debt - adminBal + 1n;
    await send(new Transaction().add(createTransferInstruction(
      wsAta(user.publicKey), wsAta(admin.publicKey), user.publicKey, need, [], TOKEN_2022_PROGRAM_ID
    )), [user]);
  }
  await rpc("bid", program.methods.bid(new BN(auctionDebt.toString())).accounts({
    bidder: admin.publicKey, vault, auction: auctionOf(vault), collateralMint,
    bidderCollateralAta: collAta(admin.publicKey),
    kickerPendingReturns: pendingOf(admin.publicKey), programCollateralPool: programCollateralVault,
    bondEscrow: bondEscrowOf(vault), globalState, wsxmrMint,
    bidderWsxmrAta: wsAta(admin.publicKey), vaultCollateralEscrow: vaultEscrowOf(vault),
    collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
  }), []);
  const v2 = await program.account.vault.fetch(vault);
  state.checks = state.checks || {};
  state.checks.auction_settled = {
    debtAfter: v2.normalizedDebt.toString(),
    kickActive: v2.kickActive,
    frozen: v2.frozen,
  };
  mark("done", state.checks.auction_settled);
  if (process.env.RESTART_PEG_AFTER_DONE === "1") {
    try {
      execSync("pm2 restart peg-solana-devnet --update-env", { stdio: "pipe" });
      console.log("restarted peg-solana-devnet after liquidation rehearsal");
    } catch (e) {
      console.log("pm2 peg restart failed:", (e.message || "").slice(0, 120));
    }
  }
}

const PHASES = {
  setup: phaseSetup, mint: phaseMint, timeout_wait: phaseTimeoutWait,
  pump: phasePump, hold: phaseHold, await_open: phaseAwaitOpen, bid: phaseBid,
};

async function tick() {
  const fn = PHASES[state.phase];
  if (!fn) { console.log("rehearsal complete — phase:", state.phase); return true; }
  const r = await fn();
  return state.phase === "done";
}

(async () => {
  const loop = process.argv.includes("--loop");
  save();
  for (;;) {
    try {
      const done = await tick();
      if (done) { console.log("DONE. evidence:", EVIDENCE_FILE); process.exit(0); }
    } catch (e) {
      console.error("[tick error]", (e.message || String(e)).slice(0, 300));
      state.log.push({ at: new Date().toISOString(), error: (e.message || "").slice(0, 300) });
      save();
    }
    if (!loop) break;
    await sleep(5 * 60 * 1000);
  }
})();
