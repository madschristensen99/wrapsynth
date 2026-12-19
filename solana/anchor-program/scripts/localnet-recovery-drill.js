#!/usr/bin/env node
// localnet-recovery-drill.js — end-to-end recovery-CLI proof for dead-LP mints.
// Runs against the already-initialized local test-lifecycle validator used by
// tests/vault_manager.ts. The LP performs the interactive part, then disappears;
// the user completes both permissionless collateral refunds through the standalone
// recovery CLI and withdraws the proceeds. Local short constants compress the
// production timeout sequence without changing the instruction path.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const anchor = require("@coral-xyz/anchor");
const { keccak_256 } = require("@noble/hashes/sha3");
const { Point } = require("@noble/ed25519");
const {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
} = require("@solana/web3.js");
const {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
} = require("@solana/spl-token");

const RPC = process.env.LOCALNET_URL || "http://localhost:8899";
const conn = new Connection(RPC, "confirmed");
const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "../target/idl/wrapsynth_vault_manager.json"), "utf8"));
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(`${process.env.HOME}/.config/solana/id.json`, "utf8"))));
const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: "confirmed" });
const program = new anchor.Program(idl, provider);
const programId = program.programId;
const BN = anchor.BN;

const findPda = (seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const globalState = findPda([Buffer.from("global_state")]);
const wsxmrMint = findPda([Buffer.from("wsxmr_mint")]);
const marketPool = findPda([Buffer.from("market_pool")]);
const programCollateralVault = findPda([Buffer.from("program_collateral")]);
const solEscrow = findPda([Buffer.from("sol_escrow")]);
const vaultOf = (lp) => findPda([Buffer.from("vault"), lp.toBuffer()]);
const vaultAllowlistOf = (lp) => findPda([Buffer.from("vault_allowlist"), lp.toBuffer()]);
const vaultEscrowOf = (vault) => findPda([Buffer.from("vault_collateral"), vault.toBuffer()]);
const pendingOf = (owner) => findPda([Buffer.from("pending_returns"), owner.toBuffer()]);
const mintRequestOf = (id, owner) => findPda([Buffer.from("mint_request"), owner.toBuffer(), id]);
const collAta = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const mintRequestId = (initiator, vault, xmrAmt, commitment, nonce) => Buffer.from(keccak_256(Buffer.concat([
  initiator.toBuffer(), vault.toBuffer(), le64(xmrAmt), commitment, le64(nonce),
])));
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const leScalar = (s) => {
  let x = 0n;
  for (let i = 0; i < 32; i++) x |= BigInt(s[i]) << BigInt(i * 8);
  return x % ED25519_L;
};
const pubKey = (s) => Buffer.from(Point.BASE.multiply(leScalar(s)).toRawBytes());
const commitmentOf = (s) => Buffer.from(keccak_256(pubKey(s)));
function makeSecret() {
  const secret = crypto.randomBytes(32);
  secret[31] &= 0x0f;
  return { secret, commitment: commitmentOf(secret), pubKey: pubKey(secret) };
}
const nonce = () => BigInt("0x" + crypto.randomBytes(8).toString("hex"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function chainNow() {
  const slot = await conn.getSlot("confirmed");
  return (await conn.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
}
async function waitChainTime(target) {
  for (;;) {
    const now = await chainNow();
    if (now >= target) return now;
    await sleep(350);
  }
}
async function rpc(builder, signers = []) {
  const tx = await builder.transaction();
  tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
  return provider.sendAndConfirm(tx, signers);
}
async function createAta(mint, owner, tokenProgram) {
  const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
  if (await conn.getAccountInfo(ata)) return ata;
  await provider.sendAndConfirm(new anchor.web3.Transaction().add(
    createAssociatedTokenAccountInstruction(admin.publicKey, ata, owner, mint, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID),
  ), [admin]);
  return ata;
}
async function transferSol(to, lamports) {
  await provider.sendAndConfirm(new anchor.web3.Transaction().add(
    anchor.web3.SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: to, lamports }),
  ), [admin]);
}
function writeKeypair(file, kp) {
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
}
function statusName(status) { return Object.keys(status)[0]; }

(async () => {
  const gs = await program.account.globalState.fetch(globalState);
  const pool = await program.account.marketPool.fetch(marketPool);
  const collateralMint = new PublicKey(gs.collateralMint);
  const lp = Keypair.generate();
  const user = Keypair.generate();
  const userFile = "/tmp/wrapsynth-local-recovery-user.json";
  writeKeypair(userFile, user);
  await transferSol(lp.publicKey, 2_000_000_000);
  await transferSol(user.publicKey, 1_000_000_000);
  await rpc(program.methods.initializePendingReturns().accounts({
    owner: user.publicKey,
    pendingReturns: pendingOf(user.publicKey),
    systemProgram: SystemProgram.programId,
  }), [user]);

  const vault = vaultOf(lp.publicKey);
  const vaultEscrow = vaultEscrowOf(vault);
  await rpc(program.methods.setVaultAllowlist(lp.publicKey, true).accounts({
    authority: admin.publicKey,
    globalState,
    vaultAllowlistEntry: vaultAllowlistOf(lp.publicKey),
    systemProgram: SystemProgram.programId,
  }), [admin]);
  await rpc(program.methods.createVault().accounts({
    lp: lp.publicKey,
    vault,
    globalState,
    vaultAllowlistEntry: vaultAllowlistOf(lp.publicKey),
    collateralMint,
    vaultCollateralEscrow: vaultEscrow,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [lp]);
  await rpc(program.methods.setMintTimeout(new BN(10)).accounts({ lp: lp.publicKey, vault }), [lp]);

  const lpCollAta = await createAta(collateralMint, lp.publicKey, TOKEN_PROGRAM_ID);
  const userCollAta = await createAta(collateralMint, user.publicKey, TOKEN_PROGRAM_ID);
  const lpWsAta = await createAta(wsxmrMint, lp.publicKey, TOKEN_2022_PROGRAM_ID);
  const userWsAta = await createAta(wsxmrMint, user.publicKey, TOKEN_2022_PROGRAM_ID);
  await mintTo(conn, admin, collateralMint, lpCollAta, admin, 100n * 1_000_000_000n);
  await rpc(program.methods.depositCollateral(new BN((50n * 1_000_000_000n).toString())).accounts({
    lp: lp.publicKey,
    vault,
    globalState,
    marketPool,
    collateralMint,
    lpCollateralAta: lpCollAta,
    vaultCollateralEscrow: vaultEscrow,
    auction: null,
    bondEscrow: null,
    kickerPendingReturns: null,
    programCollateralPool: null,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
  }), [lp]);

  const xmrAmount = 10_000_000_000n; // 0.01 XMR => 0.01 wsXMR
  async function initiateOne(label) {
    const secret = makeSecret();
    const n = nonce();
    const id = mintRequestId(user.publicKey, vault, xmrAmount, secret.commitment, n);
    const req = mintRequestOf(id, user.publicKey);
    await rpc(program.methods.initiateMint(
      new BN(xmrAmount.toString()), Array.from(secret.commitment), Array.from(secret.pubKey), Array.from(id),
      1000, new BN("18446744073709551615"),
    ).accounts({
      initiator: user.publicKey,
      recipient: user.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
      griefingEscrow: solEscrow,
      initiatorPendingReturns: pendingOf(user.publicKey),
      systemProgram: SystemProgram.programId,
    }), [user]);
    const lpSecret = makeSecret();
    await rpc(program.methods.provideLpKey(
      Array.from(lpSecret.pubKey), Array.from(lpSecret.pubKey), Array.from(lpSecret.commitment),
    ).accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }), [lp]);
    const state = await program.account.mintRequest.fetch(req);
    console.log(`${label}: initiated/keyed ${req.toBase58()} timeout=${state.timeout.toString()}`);
    return { req, initialTimeout: Number(state.timeout.toString()) };
  }

  const keyed = await initiateOne("key-cancelled path");
  const ready = await initiateOne("expired-ready path");
  await rpc(program.methods.setMintReady().accounts({
    lp: lp.publicKey, vault, globalState, marketPool, mintRequest: ready.req,
  }), [lp]);
  const readyState = await program.account.mintRequest.fetch(ready.req);
  const readyTimeout = Number(readyState.timeout.toString());
  console.log(`LP is now dead; no further LP-signed action will occur`);

  // The LP never reveals. First cancel the keyed mint after its original timeout.
  await waitChainTime(keyed.initialTimeout + 1);
  const cancelAccounts = (req) => ({
    caller: user.publicKey,
    vault,
    globalState,
    marketPool,
    mintRequest: req,
    initiatorReturns: pendingOf(user.publicKey),
    wsxmrMint,
    recipientWsxmrAta: userWsAta,
    lpWsxmrAta: lpWsAta,
    collateralMint,
    vaultCollateralEscrow: vaultEscrow,
    collateralEscrow: programCollateralVault,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });
  await rpc(program.methods.cancelMint().accounts(cancelAccounts(keyed.req)), [user]);
  const keyedCancelled = await program.account.mintRequest.fetch(keyed.req);
  if (statusName(keyedCancelled.status) !== "keyCancelled") throw new Error("keyed mint did not enter keyCancelled");

  // The ready mint has the race grace before cancellation. After cancel it enters
  // expiredReady and starts the LP's short localnet claim window.
  await waitChainTime(readyTimeout + 2);
  await rpc(program.methods.cancelMint().accounts(cancelAccounts(ready.req)), [user]);
  const expiredReady = await program.account.mintRequest.fetch(ready.req);
  if (statusName(expiredReady.status) !== "expiredReady") throw new Error("ready mint did not enter expiredReady");

  const refundOpen = Math.max(
    Number(keyedCancelled.timeout.toString()),
    Number(expiredReady.timeout.toString()),
  ) + 2;
  await waitChainTime(refundOpen);

  const localConfig = {
    cluster: "localnet",
    rpc: RPC,
    programId: programId.toBase58(),
    globalState: globalState.toBase58(),
    wsxmrMint: wsxmrMint.toBase58(),
    collateralMint: collateralMint.toBase58(),
    collateralDecimals: 9,
    programCollateralVault: programCollateralVault.toBase58(),
    marketPool: marketPool.toBase58(),
    deployerAuthority: admin.publicKey.toBase58(),
    externalPools: [],
    market: {
      pool: marketPool.toBase58(),
      collateralVault: pool.collateralVault.toBase58(),
      wsxmrVault: pool.wsxmrVault.toBase58(),
      coLpRequestEscrow: pool.colpRequestEscrow.toBase58(),
    },
  };
  const configFile = "/tmp/wrapsynth-localnet-recovery-config.json";
  fs.writeFileSync(configFile, JSON.stringify(localConfig, null, 2));
  const env = {
    ...process.env,
    DEVNET_CONFIG: configFile,
    DEVNET_URL: RPC,
    GPA_URL: RPC,
    SECRET_RACE_GRACE_SECONDS: "2",
    BURN_FINALIZE_GRACE_SECONDS: "10",
  };
  const cli = path.join(__dirname, "../../recovery-cli/recover.js");
  const inspect = execFileSync("node", [cli, "inspect", userFile], { env, encoding: "utf8" });
  if (!inspect.includes("reclaimParkedDeposit") || !inspect.includes("sweepUnclaimedExpiredMint")) {
    throw new Error(`recovery CLI did not identify both dead-LP refunds:\n${inspect}`);
  }
  const keyedBefore = await program.account.mintRequest.fetch(keyed.req);
  const readyBefore = await program.account.mintRequest.fetch(ready.req);
  const expected = BigInt(keyedBefore.lockedCollateral.toString()) + BigInt(readyBefore.lockedCollateral.toString());
  const settle = execFileSync("node", [cli, "settle", userFile], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  console.log(settle.trim());
  const keyedAfter = await program.account.mintRequest.fetch(keyed.req);
  const readyAfter = await program.account.mintRequest.fetch(ready.req);
  if (statusName(keyedAfter.status) !== "cancelled" || statusName(readyAfter.status) !== "cancelled") {
    throw new Error(`unexpected terminal statuses ${statusName(keyedAfter.status)}/${statusName(readyAfter.status)}`);
  }
  const pending = await program.account.pendingReturns.fetch(pendingOf(user.publicKey));
  if (BigInt(pending.collateralAmount.toString()) !== expected) {
    throw new Error(`pending collateral ${pending.collateralAmount} != expected ${expected}`);
  }
  const withdraw = execFileSync("node", [cli, "withdraw", userFile], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  console.log(withdraw.trim());
  const userCollBalance = BigInt((await getAccount(conn, userCollAta, undefined, TOKEN_PROGRAM_ID)).amount.toString());
  if (userCollBalance !== expected) throw new Error(`withdrawn collateral ${userCollBalance} != expected ${expected}`);

  const evidence = {
    verdict: "PASS",
    cluster: "localnet-test-lifecycle",
    finishedAt: new Date().toISOString(),
    user: user.publicKey.toBase58(),
    vault: vault.toBase58(),
    keyCancelledMint: keyed.req.toBase58(),
    expiredReadyMint: ready.req.toBase58(),
    refundedCollateral: expected.toString(),
    note: "LP signed no transaction after keying/readying the mints; recovery CLI settle executed reclaimParkedDeposit and sweepUnclaimedExpiredMint, then withdraw paid the collateral to the user",
  };
  const evidenceJson = JSON.stringify(evidence, null, 2);
  fs.writeFileSync("/tmp/wrapsynth-localnet-recovery-evidence.json", evidenceJson);
  fs.writeFileSync(path.join(__dirname, "../../recovery-cli/localnet-mint-recovery-evidence.json"), evidenceJson + "\n");
  console.log("LOCALNET RECOVERY CLI DRILL PASS", JSON.stringify(evidence));
})().catch((e) => {
  console.error("LOCALNET RECOVERY CLI DRILL FAIL:", e.message || e);
  process.exitCode = 1;
});
