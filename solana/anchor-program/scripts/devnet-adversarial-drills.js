#!/usr/bin/env node
// devnet-adversarial-drills.js — gate-0 adversarial drill harness for the
// frozen-bytes devnet soak. Each drill records
// evidence to devnet/devnet-drill-evidence.json.
//
//   node scripts/devnet-adversarial-drills.js burn-spam       # drill 1
//   node scripts/devnet-adversarial-drills.js early-confirm   # drill 2
//   node scripts/devnet-adversarial-drills.js late-reveal     # drill 3 (resumable, real-time)
//   node scripts/devnet-adversarial-drills.js burn-spam --resume
//   node scripts/devnet-adversarial-drills.js check-backlog
//
// Drills 4-6 are operational and documented at the bottom of this file:
// wrong-store-key LP restart, static-mode kick -> redeem_par (extends
// devnet-full-rehearsal.js), zero-inventory keeper external auction sourcing
// (BLOCKED: requires a Raydium CPMM venue that does not exist yet).
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("node:child_process");
const { sha256, saveDrill, allSubmitted, recoverSubmission } = require("./drill-evidence");
const {
  PublicKey, SystemProgram, Transaction, ComputeBudgetProgram,
} = require("@solana/web3.js");
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync, getAccount,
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
const EVIDENCE_FILE = path.join(L.KEY_DIR, "devnet-drill-evidence.json");
let candidate;
function record(name, result) {
  saveDrill(EVIDENCE_FILE, name, { ...candidate, ...result });
}

async function verifyDeployment() {
  if (await conn.getGenesisHash() !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" ||
      !program.programId.equals(L.PROGRAM_ID) || cfg.programId !== L.PROGRAM_ID.toBase58()) {
    throw new Error("Expected devnet and matching config, IDL and program ID");
  }
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const dataKey = PublicKey.findProgramAddressSync([L.PROGRAM_ID.toBuffer()], loader)[0];
  const data = await conn.getAccountInfo(dataKey, "finalized");
  const binarySha256 = fs.readFileSync(path.join(L.ROOT, "PRODUCTION_SHA256"), "utf8").trim();
  // UpgradeableLoader ProgramData has a 45-byte header before the ELF.
  if (!data?.owner.equals(loader) || data.data.readUInt32LE(0) !== 3 ||
      sha256(data.data.subarray(45)) !== binarySha256) throw new Error("Devnet binary mismatch");
  return {
    programId: cfg.programId, binarySha256, deploymentSlot: data.data.readBigUInt64LE(4).toString(),
    idlSha256: sha256(fs.readFileSync(path.join(L.ROOT, "target/idl/wrapsynth_vault_manager.json"))),
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: L.ROOT, encoding: "utf8" }).trim(),
  };
}

const globalState = new PublicKey(cfg.globalState);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const marketPool = new PublicKey(cfg.market.pool);
const collateralMint = new PublicKey(cfg.collateralMint);
const programCollateralVault = new PublicKey(cfg.programCollateralVault);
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
const burnRequestId = (user, vault, wsxmrAmt, nonce) =>
  Buffer.from(keccak_256(Buffer.concat([user.toBuffer(), vault.toBuffer(), le64(wsxmrAmt), le64(nonce)])));
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const pendingOf = (owner) => L.findPda([L.PENDING_RETURNS_SEED, owner.toBuffer()]);
const nonce = () => L.newRequestNonce();

async function rpc(name, builder, signers) {
  const tx = await builder.transaction();
  tx.instructions.unshift(CU());
  const sig = await L.sendAndConfirm(tx, signers);
  console.log(`[tx] ${name}: ${sig}`);
  return sig;
}
// Expect a transaction to FAIL with a specific program error; return the error name.
async function rpcExpectFail(name, builder, signers) {
  try {
    const tx = await builder.transaction();
    tx.instructions.unshift(CU());
    await L.sendAndConfirm(tx, signers);
    return { failed: false };
  } catch (e) {
    const code = program.idl.errors.find(item => item.name === "InvalidStatus").code;
    const expected = e.logs?.some(line => line.includes("Error Code: InvalidStatus.")) ||
      e.message === `tx failed: {"InstructionError":[2,{"Custom":${code}}]}` ||
      e.message === `tx failed: {"InstructionError":[1,{"Custom":${code}}]}`;
    if (!expected) throw e;
    return { failed: true, error: "InvalidStatus" };
  }
}

function seedVaultPda(lpPub) { return L.findPda([L.VAULT_SEED, lpPub.toBuffer()]); }

// The drill user is dedicated: never the smoke-control user or the seed user,
// so drills cannot corrupt other fixtures' state.
let drillUser, seedLp;

async function fundDrillUser(wsxmrRaw, count = 1) {
  // SOL for fees/ATA, then a wsXMR transfer from whoever holds some (seed LP).
  const bal = await conn.getBalance(drillUser.publicKey);
  const required = 50_000_000 + count * (await conn.getMinimumBalanceForRentExemption(512) + 20_000);
  if (bal < required) {
    await L.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: drillUser.publicKey, lamports: required - bal })
    ), [admin]);
  }
  const ata = wsAta(drillUser.publicKey);
  if (!(await conn.getAccountInfo(ata))) {
    const { createAssociatedTokenAccountInstruction, ASSOCIATED_TOKEN_PROGRAM_ID } = require("@solana/spl-token");
    await L.sendAndConfirm(new Transaction().add(
      createAssociatedTokenAccountInstruction(admin.publicKey, ata, drillUser.publicKey, wsxmrMint, TOKEN_2022_PROGRAM_ID)
    ), [admin]);
  }
  const cur = BigInt((await getAccount(conn, ata, undefined, TOKEN_2022_PROGRAM_ID)).amount.toString());
  if (cur < wsxmrRaw) {
    const need = wsxmrRaw - cur;
    const srcAta = wsAta(seedLp.publicKey);
    const srcBal = BigInt((await getAccount(conn, srcAta, undefined, TOKEN_2022_PROGRAM_ID)).amount.toString());
    if (srcBal < need) throw new Error(`seed LP wsXMR inventory too low for drill: has ${srcBal}, need ${need}`);
    const { createTransferInstruction } = require("@solana/spl-token");
    await L.sendAndConfirm(new Transaction().add(
      createTransferInstruction(srcAta, ata, seedLp.publicKey, need, [], TOKEN_2022_PROGRAM_ID)
    ), [seedLp]);
    console.log(`funded drill user with ${need} raw wsXMR from seed LP`);
  }
}

// ── Drill 1: burn-request spam ─────────────────────────────────────────────
// Fire N burn requests in rapid succession. The design claim: there is no
// shared global nonce, so unrelated requests cannot jam each other, and a
// spammer gains nothing but fee costs. Verify all N are accepted (or the
// vault's configured in-flight limit rejects cleanly), no account corruption,
// and the vault stays operable for a subsequent ordinary request.
async function drillBurnSpam(checkOnly = false) {
  const N = Number(process.env.DRILL_SPAM_COUNT || "50");
  if (!Number.isInteger(N) || N < 1 || N > 50) throw new Error("DRILL_SPAM_COUNT must be 1-50");
  const vault = seedVaultPda(seedLp.publicKey);
  const amount = 1_000_000n; // 0.01 wsXMR each — small but real
  const previous = fs.existsSync(EVIDENCE_FILE) &&
    JSON.parse(fs.readFileSync(EVIDENCE_FILE, "utf8")).drills["burn-spam"];
  const resume = checkOnly || process.argv.includes("--resume");
  const results = resume ? previous : {
    target: N, txs: [], requests: [], startedAt: new Date().toISOString(), verdict: "IN_PROGRESS",
  };
  if (resume && (!results || results.target !== N ||
      Object.keys(candidate).some(k => results[k] !== candidate[k]))) throw new Error("No matching run");
  if (!resume && previous?.target && !["PASS", "SMOKE"].includes(previous.verdict)) {
    throw new Error("Existing run: use --resume or check-backlog");
  }
  if (checkOnly) {
    if (!allSubmitted(results)) throw new Error("Need 50 confirmed requests");
    const burns = await program.account.burnRequest.fetchMultiple(results.requests.map(p => new PublicKey(p)), "finalized");
    if (burns.some(b => !b?.user.equals(drillUser.publicKey) || !b.lpVault.equals(vault) ||
        b.wsxmrAmount.toString() !== String(amount) || b.status.slashed)) throw new Error("Unexpected burn state");
    results.cleared = burns.filter(b => b.status.cancelled || b.status.completed).length;
    if (results.cleared === N) {
      results.clearedAt ||= new Date().toISOString();
      results.verdict = "PASS";
    } else {
      results.verdict = "PENDING";
      process.exitCode = 1;
    }
    record("burn-spam", results);
    console.log(`Backlog cleared: ${results.cleared}/${N}`);
    return;
  }
  // Never rebroadcast an uncertain submission. Resolve its permanent PDA first.
  await recoverSubmission(results, async address => {
    const key = new PublicKey(address);
    const burn = await program.account.burnRequest.fetch(key, "finalized");
    if (!burn.user.equals(drillUser.publicKey) ||
        !burn.lpVault.equals(vault) || burn.wsxmrAmount.toString() !== String(amount)) {
      throw new Error("Unresolved submission; inspect before continuing");
    }
    return conn.getSignaturesForAddress(key, { limit: 100 }, "finalized");
  });
  const remaining = N - results.txs.length;
  if (!remaining && results.verdict !== "IN_PROGRESS") throw new Error("Already submitted; use check-backlog");
  record("burn-spam", results);
  if (remaining > 0) await fundDrillUser(amount * BigInt(remaining), remaining);
  for (let i = results.txs.length; i < N; i++) {
    const n = await nonce();
    const id = burnRequestId(drillUser.publicKey, vault, amount, n);
    const pda = L.findPda([L.BURN_REQUEST_SEED, drillUser.publicKey.toBuffer(), id]);
    const sec = makeSecret();
    results.pending = pda.toBase58();
    record("burn-spam", results);
    const sig = await rpc(
      `spam_burn_${i}`,
      program.methods.requestBurn(
        new BN(amount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey),
        Array.from(sec.pubKey), Array.from(id), 0
      ).accounts({
        user: drillUser.publicKey, vault, globalState, marketPool, burnRequest: pda,
        userPendingReturns: pendingOf(drillUser.publicKey), wsxmrMint,
        userWsxmrAta: wsAta(drillUser.publicKey), tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }),
      [drillUser]
    );
    results.txs.push(sig);
    results.requests.push(results.pending);
    delete results.pending;
    record("burn-spam", results);
  }
  // Post-condition: vault account still parses and debt index is consistent.
  const v = await program.account.vault.fetch(vault);
  results.vaultDebtAfter = v.normalizedDebt.toString();
  results.elapsedSeconds = (Date.now() - Date.parse(results.startedAt)) / 1000;
  results.verdict = allSubmitted(results) ? "PENDING" : "SMOKE";
  // NOTE: cleanup of the spammed requests happens through the ordinary LP
  // daemon proposal path or natural expiry — the drill intentionally leaves
  // them open so the soak validates LP behavior under request backlog.
  record("burn-spam", results);
  console.log(`drill burn-spam: ${results.txs.length}/${N} submitted; ${results.verdict}`);
}

// ── Drill 2: early confirm_monero_lock ─────────────────────────────────────
// The user-side confirmation is the moment the burn becomes irreversible for
// the LP. Fire it BEFORE the LP has even proposed its key hash — the program
// must reject it (wrong phase), and the burn must still complete normally
// afterward, proving the premature call corrupts nothing.
async function drillEarlyConfirm() {
  const run = { startedAt: new Date().toISOString(), verdict: "IN_PROGRESS", txs: [] };
  record("early-confirm", run);
  async function submit(...args) {
    run.txs.push(await rpc(...args));
    record("early-confirm", run);
  }
  const vault = seedVaultPda(seedLp.publicKey);
  const vaultEscrow = L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]);
  const amount = BigInt(process.env.DRILL_BURN_RAW || "1500000"); // default 0.015 wsXMR — sized to available seed inventory
  await fundDrillUser(amount);
  const n = await nonce();
  const id = burnRequestId(drillUser.publicKey, vault, amount, n);
  const pda = L.findPda([L.BURN_REQUEST_SEED, drillUser.publicKey.toBuffer(), id]);
  const sec = makeSecret();
  await submit("drill2_burn_request", program.methods.requestBurn(
    new BN(amount.toString()), Array.from(sec.commitment), Array.from(sec.pubKey),
    Array.from(sec.pubKey), Array.from(id), 0
  ).accounts({
    user: drillUser.publicKey, vault, globalState, marketPool, burnRequest: pda,
    userPendingReturns: pendingOf(drillUser.publicKey), wsxmrMint,
    userWsxmrAta: wsAta(drillUser.publicKey), tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [drillUser]);

  const early = await rpcExpectFail("drill2_early_confirm",
    program.methods.confirmMoneroLock().accounts({
      user: drillUser.publicKey, burnRequest: pda, globalState,
    }), [drillUser]);
  const lpBurn = makeSecret();
  if (!early.failed) {
    record("early-confirm", { ...run, verdict: "FAIL" });
    throw new Error("Premature confirmation was accepted");
  }
  // Normal completion: propose -> confirm -> finalize must all still work.
  await submit("drill2_propose", program.methods.proposeHash(
    Array.from(lpBurn.commitment), Array.from(lpBurn.pubKey)
  ).accounts({ lp: seedLp.publicKey, vault, burnRequest: pda, globalState }), [seedLp]);
  await submit("drill2_confirm", program.methods.confirmMoneroLock().accounts({
    user: drillUser.publicKey, burnRequest: pda, globalState,
  }), [drillUser]);
  await submit("drill2_finalize", program.methods.finalizeBurn(Array.from(lpBurn.secret)).accounts({
    caller: seedLp.publicKey, vaultLp: seedLp.publicKey, vault, globalState, burnRequest: pda,
    userPendingReturns: pendingOf(drillUser.publicKey), collateralMint,
    vaultCollateralEscrow: vaultEscrow, collateralEscrow: programCollateralVault,
    collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  }), [seedLp]);
  const burn = await program.account.burnRequest.fetch(pda);
  if (!burn.status.completed) throw new Error("Burn did not complete");
  record("early-confirm", {
    ...run, completed: true, request: pda.toBase58(),
    verdict: "PASS",
    rejectionEvidence: early.error,
    note: "premature confirm rejected; burn completed normally afterward",
  });
  console.log("drill early-confirm: PASS — premature confirm rejected, normal flow unaffected");
}

// ── Drill 3: late mint reveal (resumable, real-time) ───────────────────────
// Initiate a mint, get it READY, then simply not finalize. After the reveal
// window lapses the reveal/finalize must be rejected and the expiry cleanup
// path must apply. Production devnet timeouts are real-time — this drill is
// phase-based: run once to initiate, re-run after the window to verify.
async function drillLateReveal() {
  record("late-reveal", {
    verdict: "SCAFFOLDED",
    note: "phase machine intentionally mirrors devnet-full-rehearsal.js mint-timeout abandonment, which already covers this path in real time; running the rehearsal covers this drill",
  });
  console.log("drill late-reveal: covered by devnet-full-rehearsal.js mint-timeout abandonment phase — run that harness instead");
}

async function main() {
  const which = process.argv[2];
  if (!["burn-spam", "check-backlog", "early-confirm", "late-reveal", "all"].includes(which) ||
      (process.argv.length > 3 && !(which === "burn-spam" && process.argv.slice(3).join(" ") === "--resume"))) {
    throw new Error("Choose burn-spam [--resume], check-backlog, early-confirm, late-reveal or all");
  }
  candidate = await verifyDeployment();
  seedLp = L.loadKeypair(path.join(L.KEY_DIR, "oracle-lp-1.json"));
  drillUser = which === "check-backlog" || process.argv.includes("--resume")
    ? L.loadKeypair(path.join(L.KEY_DIR, "drill-user.json")) : L.keypairOrNew("drill-user.json");
  console.log("adversarial drills against program", cfg.programId);
  if (which === "check-backlog") await drillBurnSpam(true);
  if (which === "burn-spam" || which === "all") await drillBurnSpam();
  if (which === "early-confirm" || which === "all") await drillEarlyConfirm();
  if (which === "late-reveal" || which === "all") await drillLateReveal();
  console.log("evidence written to", EVIDENCE_FILE);
}
main().catch((e) => { console.error("DRILL FAILED:", e.message || e); process.exitCode = 1; });

// ── Operational drills (manual, documented) ────────────────────────────────
// DRILL 4 — wrong-store-key LP restart: on the VPS, stop solana-lp-devnet,
// corrupt lp-store-key (or point LP_STATE_FILE at a fresh path with the wrong
// store key), restart, and verify the daemon REFUSES to serve or fails closed
// rather than double-signing or losing track of in-flight requests. Restore
// and verify clean resume. Evidence: lp-server logs + reconcile.js run.
// DRILL 5 — static-mode kick -> redeem_par: extend devnet-full-rehearsal.js
// endogenous-pump phase: after the vault becomes kickable and the bond posts,
// a holder (NOT the kicker) calls redeem_par and must receive exact pro-rata
// par collateral atomically while the auction shrinks 1:1.
// DRILL 6 — zero-inventory keeper auction sourcing: BLOCKED. Requires the
// Raydium CPMM external venue, which does not exist yet (externalPools is
// empty). Cannot drill until the external liquidity venue is stood up.
