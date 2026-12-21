#!/usr/bin/env node
// localnet-burn-recovery-drill.js — end-to-end recovery-CLI proof for burn exits.
// Runs against the already-initialized local test-lifecycle validator used by
// tests/vault_manager.ts. The LP performs only the interactive setup, then
// disappears; the user executes every due exit through the standalone CLI.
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
  getAssociatedTokenAddressSync,
  mintTo,
  transferChecked,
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
const burnRequestOf = (id, owner) => findPda([Buffer.from("burn_request"), owner.toBuffer(), id]);
const coLpPositionOf = (vault, owner, n) => findPda([Buffer.from("co_lp_position"), vault.toBuffer(), owner.toBuffer(), le64(n)]);
const collAta = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const le64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b; };
const XMR_TO_WSXMR_DIVISOR = 10_000n;
const mintRequestId = (initiator, vault, xmrAmt, commitment, nonce) => Buffer.from(keccak_256(Buffer.concat([
  initiator.toBuffer(), vault.toBuffer(), le64(xmrAmt), commitment, le64(nonce),
])));
const burnRequestId = (user, vault, wsxmrAmt, nonce) => Buffer.from(keccak_256(Buffer.concat([
  user.toBuffer(), vault.toBuffer(), le64(wsxmrAmt), le64(nonce),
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
const statusName = (status) => Object.keys(status)[0];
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

(async () => {
  const gs = await program.account.globalState.fetch(globalState);
  const pool = await program.account.marketPool.fetch(marketPool);
  const collateralMint = new PublicKey(gs.collateralMint);
  const lp = Keypair.generate();
  const userA = Keypair.generate();
  const userB = Keypair.generate();
  const userAFile = "/tmp/wrapsynth-local-burn-user-a.json";
  const userBFile = "/tmp/wrapsynth-local-burn-user-b.json";
  writeKeypair(userAFile, userA);
  writeKeypair(userBFile, userB);
  for (const kp of [lp, userA, userB]) await transferSol(kp.publicKey, 1_500_000_000);
  for (const kp of [userA, userB]) {
    await rpc(program.methods.initializePendingReturns().accounts({
      owner: kp.publicKey,
      pendingReturns: pendingOf(kp.publicKey),
      systemProgram: SystemProgram.programId,
    }), [kp]);
  }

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
  await rpc(program.methods.setBurnTimeout(new BN(15)).accounts({ lp: lp.publicKey, vault }), [lp]);

  const lpCollAta = await createAta(collateralMint, lp.publicKey, TOKEN_PROGRAM_ID);
  const lpWsAta = await createAta(wsxmrMint, lp.publicKey, TOKEN_2022_PROGRAM_ID);
  for (const kp of [userA, userB]) {
    await createAta(collateralMint, kp.publicKey, TOKEN_PROGRAM_ID);
    await createAta(wsxmrMint, kp.publicKey, TOKEN_2022_PROGRAM_ID);
  }
  await mintTo(conn, admin, collateralMint, lpCollAta, admin, 30n * 1_000_000_000n);
  await rpc(program.methods.depositCollateral(new BN((20n * 1_000_000_000n).toString())).accounts({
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

  async function completeMint(user, wsxmrAmount) {
    const xmrAmount = wsxmrAmount * XMR_TO_WSXMR_DIVISOR;
    const secret = makeSecret();
    const lpSecret = makeSecret();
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
    await rpc(program.methods.provideLpKey(
      Array.from(lpSecret.pubKey), Array.from(lpSecret.pubKey), Array.from(lpSecret.commitment),
    ).accounts({ lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req }), [lp]);
    await rpc(program.methods.setMintReady().accounts({
      lp: lp.publicKey, vault, globalState, marketPool, mintRequest: req,
    }), [lp]);
    await rpc(program.methods.revealSecret(Array.from(secret.secret)).accounts({
      caller: user.publicKey, mintRequest: req,
    }), [user]);
    await rpc(program.methods.finalizeMint().accounts({
      caller: user.publicKey,
      vault,
      globalState,
      marketPool,
      mintRequest: req,
      wsxmrMint,
      recipientWsxmrAta: wsAta(user.publicKey),
      lpWsxmrAta: lpWsAta,
      pendingReturns: pendingOf(user.publicKey),
      collateralMint,
      vaultCollateralEscrow: vaultEscrow,
      collateralEscrow: programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [user]);
  }

  // 0.2 wsXMR per user is enough inventory for all drill burns while making the
  // debt-share minimum exceed any accidental dust-sized request.
  await completeMint(userA, 20_000_000n);
  await completeMint(userB, 20_000_000n);

  // The lifecycle acceptance tests deliberately empty the shared local market.
  // Re-seed a small two-sided position and let all test-scale TWAP windows
  // (15/20/25s) fill so request_burn stores a nonzero settlement price.
  await transferChecked(
    conn, userA, wsAta(userA.publicKey), wsxmrMint, lpWsAta, userA.publicKey,
    200_000, 8, [], undefined, TOKEN_2022_PROGRAM_ID,
  );
  const liquidityNonce = nonce();
  await rpc(program.methods.userOpenCoLp(
    new BN(100_000), new BN(500_000), new BN(liquidityNonce.toString()),
  ).accounts({
    lp: lp.publicKey,
    vault,
    globalState,
    marketPool,
    coLpPosition: coLpPositionOf(vault, lp.publicKey, liquidityNonce),
    collateralMint,
    wsxmrMint,
    vaultCollateralEscrow: vaultEscrow,
    marketCollateralVault: pool.collateralVault,
    marketWsxmrVault: pool.wsxmrVault,
    lpWsxmrAta: lpWsAta,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [lp]);
  const liquidityStart = await chainNow();
  await waitChainTime(liquidityStart + 26);

  const burnAmount = 1_000_000n; // protocol minimum, 0.01 wsXMR
  async function requestBurn(user, label) {
    const secret = makeSecret();
    const n = nonce();
    const id = burnRequestId(user.publicKey, vault, burnAmount, n);
    const pda = burnRequestOf(id, user.publicKey);
    await rpc(program.methods.requestBurn(
      new BN(burnAmount.toString()), Array.from(secret.commitment), Array.from(secret.pubKey),
      Array.from(secret.pubKey), Array.from(id), 0,
    ).accounts({
      user: user.publicKey,
      vault,
      globalState,
      marketPool,
      burnRequest: pda,
      userPendingReturns: pendingOf(user.publicKey),
      wsxmrMint,
      userWsxmrAta: wsAta(user.publicKey),
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), [user]);
    const state = await program.account.burnRequest.fetch(pda);
    console.log(`${label}: requested ${pda.toBase58()} deadline=${state.deadline.toString()}`);
    return { user, label, pda, secret, deadline: Number(state.deadline.toString()), state };
  }
  async function propose(burn) {
    burn.lpSecret = makeSecret();
    await rpc(program.methods.proposeHash(
      Array.from(burn.lpSecret.commitment), Array.from(burn.lpSecret.pubKey),
    ).accounts({ lp: lp.publicKey, vault, burnRequest: burn.pda, globalState }), [lp]);
  }
  async function confirm(burn) {
    await rpc(program.methods.confirmMoneroLock().accounts({
      user: burn.user.publicKey, burnRequest: burn.pda, globalState,
    }), [burn.user]);
  }

  const burnsA = {
    abort: await requestBurn(userA, "abort requested burn"),
    resolve: await requestBurn(userA, "wsXMR refund for declined proposal"),
    committed: await requestBurn(userA, "committed burn slash claim"),
  };
  const burnsB = {
    force: await requestBurn(userB, "force-settle unproposed burn"),
    market: await requestBurn(userB, "settle declined proposal at market"),
  };
  for (const burn of [burnsA.resolve, burnsA.committed, burnsB.market]) await propose(burn);
  await confirm(burnsA.committed);
  // propose_hash and confirm_monero_lock both replace the deadline with a fresh
  // commit window. Use those on-chain deadlines, not the original proposal deadline.
  for (const burn of [burnsA.resolve, burnsA.committed, burnsB.market]) {
    const refreshed = await program.account.burnRequest.fetch(burn.pda);
    burn.deadline = Number(refreshed.deadline.toString());
  }
  if (burnsB.market.state.ammPriceAtRequest.toString() === "0") {
    throw new Error("local market has no mature AMM settlement price; run the lifecycle suite against this validator first");
  }

  const writeSecrets = (file, burns) => fs.writeFileSync(file, JSON.stringify(Object.values(burns).map((burn) => ({
    pda: burn.pda.toBase58(),
    userSecretHexLittleEndian: Buffer.from(burn.secret.secret).toString("hex"),
  })), null, 2), { mode: 0o600 });
  const secretsA = "/tmp/wrapsynth-local-burn-secrets-a.json";
  const secretsB = "/tmp/wrapsynth-local-burn-secrets-b.json";
  writeSecrets(secretsA, burnsA);
  writeSecrets(secretsB, burnsB);
  console.log("LP is now dead; no further LP-signed action will occur except the deliberate abandonment setup noted below");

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
  const configFile = "/tmp/wrapsynth-localnet-burn-recovery-config.json";
  fs.writeFileSync(configFile, JSON.stringify(localConfig, null, 2));
  const env = {
    ...process.env,
    DEVNET_CONFIG: configFile,
    DEVNET_URL: RPC,
    GPA_URL: RPC,
    SECRET_RACE_GRACE_SECONDS: "2",
    BURN_FINALIZE_GRACE_SECONDS: "10",
    BURN_CHOICE_WINDOW_SECONDS: "10",
  };
  const cli = path.join(__dirname, "../../recovery-cli/recover.js");
  const runCli = (args) => execFileSync("node", [cli, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const firstDeadline = Math.max(...Object.values(burnsA).map((b) => b.deadline), ...Object.values(burnsB).map((b) => b.deadline));
  await waitChainTime(firstDeadline + 11); // deadline + test BURN_FINALIZE_GRACE + margin

  const settleA = runCli(["settle", userAFile, "--burn-secret-file", secretsA]);
  console.log(settleA.trim());
  const settleB = runCli(["settle", userBFile, "--take-collateral", "--burn-secret-file", secretsB]);
  console.log(settleB.trim());

  async function burnState(burn) {
    return program.account.burnRequest.fetch(burn.pda);
  }
  const afterA = Object.fromEntries(await Promise.all(Object.entries(burnsA).map(async ([k, b]) => [k, await burnState(b)])));
  const afterB = Object.fromEntries(await Promise.all(Object.entries(burnsB).map(async ([k, b]) => [k, await burnState(b)])));
  if (statusName(afterA.abort.status) !== "cancelled") throw new Error(`abort path status ${statusName(afterA.abort.status)}`);
  if (statusName(afterA.resolve.status) !== "cancelled" || Buffer.from(afterA.resolve.userSecret).equals(Buffer.alloc(32))) {
    throw new Error("declined-proposal wsXMR refund did not store the user secret");
  }
  if (statusName(afterA.committed.status) !== "slashed" || Buffer.from(afterA.committed.userSecret).equals(Buffer.alloc(32))) {
    throw new Error("committed burn slash claim did not store the user secret");
  }
  if (statusName(afterB.force.status) !== "slashed") throw new Error(`force-settle path status ${statusName(afterB.force.status)}`);
  if (statusName(afterB.market.status) !== "slashed" || Buffer.from(afterB.market.userSecret).equals(Buffer.alloc(32))) {
    throw new Error("market settlement did not store the user secret");
  }

  // The collateral-paying exits are not complete merely because pendingReturns
  // increased: the same standalone CLI must also withdraw them without the LP.
  const asBig = (x) => BigInt(x?.toString?.() ?? x ?? 0);
  for (const [label, keypairFile, keypair] of [["userA", userAFile, userA], ["userB", userBFile, userB]]) {
    const before = await program.account.pendingReturns.fetch(pendingOf(keypair.publicKey));
    if (asBig(before.collateralAmount) + asBig(before.solAmount) === 0n) {
      throw new Error(`${label} has no pending returns to withdraw after collateral settlement`);
    }
    const withdrawal = runCli(["withdraw", keypairFile]);
    console.log(withdrawal.trim());
    const after = await program.account.pendingReturns.fetch(pendingOf(keypair.publicKey));
    if (asBig(after.collateralAmount) !== 0n || asBig(after.solAmount) !== 0n) {
      throw new Error(`${label} pending returns not empty after CLI withdrawal`);
    }
  }

  // Late abandoned-burn claim: this one is created only after the first settle so
  // the global --take-collateral choice cannot consume it as an ordinary proposal.
  const abandoned = await requestBurn(userA, "abandoned burn late wsXMR claim");
  await propose(abandoned);
  // propose_hash replaces the request-time deadline with a fresh commit window;
  // the LP can abandon only after the requester's choice window on THAT deadline.
  const abandonedRefreshed = await program.account.burnRequest.fetch(abandoned.pda);
  abandoned.deadline = Number(abandonedRefreshed.deadline.toString());
  writeSecrets(secretsA, { abandoned });
  await waitChainTime(abandoned.deadline + 11); // deadline + test BURN_CHOICE_WINDOW + margin
  await rpc(program.methods.abandonProposedBurn().accounts({
    caller: lp.publicKey,
    vault,
    globalState,
    burnRequest: abandoned.pda,
    systemProgram: SystemProgram.programId,
  }), [lp]);
  const settleAbandoned = runCli(["settle", userAFile, "--burn-secret-file", secretsA]);
  console.log(settleAbandoned.trim());
  const abandonedAfter = await burnState(abandoned);
  if (statusName(abandonedAfter.status) !== "cancelled" || abandonedAfter.abandoned ||
      Buffer.from(abandonedAfter.userSecret).equals(Buffer.alloc(32))) {
    throw new Error("abandoned-burn late claim did not complete through the CLI");
  }

  const evidence = {
    verdict: "PASS",
    cluster: "localnet-test-lifecycle",
    finishedAt: new Date().toISOString(),
    vault: vault.toBase58(),
    userA: userA.publicKey.toBase58(),
    userB: userB.publicKey.toBase58(),
    burns: {
      abort: burnsA.abort.pda.toBase58(),
      resolveDeclined: burnsA.resolve.pda.toBase58(),
      committedSlash: burnsA.committed.pda.toBase58(),
      forceSettle: burnsB.force.pda.toBase58(),
      marketSettle: burnsB.market.pda.toBase58(),
      abandonedLateClaim: abandoned.pda.toBase58(),
    },
    note: "After the interactive setup the LP disappeared; recovery-cli settle executed abortBurn, forceSettleBurn, resolveDeclinedProposal, settleDeclinedAtMarket, claimSlashedCollateral, and the abandoned-burn late claim with secrets read only from files; collateral payouts were then withdrawn through the same CLI",
  };
  const evidenceJson = JSON.stringify(evidence, null, 2);
  fs.writeFileSync("/tmp/wrapsynth-localnet-burn-recovery-evidence.json", evidenceJson);
  fs.writeFileSync(path.join(__dirname, "../../recovery-cli/localnet-burn-recovery-evidence.json"), evidenceJson + "\n");
  console.log("LOCALNET BURN RECOVERY CLI DRILL PASS", JSON.stringify(evidence));
})().catch((e) => {
  console.error("LOCALNET BURN RECOVERY CLI DRILL FAIL:", e.message || e);
  process.exitCode = 1;
});
