// Browser-level dead-LP mint recovery e2e against the live devnet deployment.
//
// Phases (production timing, so these are intentionally separate invocations):
//   node ui-recovery-browser-e2e.mjs setup   # user starts two mints in the REAL frontend; LP keys one and readies the other
//   node ui-recovery-browser-e2e.mjs cancel  # after the mint timeout(s), user cancels both without the LP
//   node ui-recovery-browser-e2e.mjs claim   # after the LP claim window + race grace, user claims both refunds in the UI
//
// The LP never reveals after setup. Uses a persistent Chromium profile so the
// browser's encrypted mint-tracking records survive between phases.
// Requires frontend/serve.mjs on :8000.

import { chromium } from "playwright";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { keccak_256 } from "@noble/hashes/sha3";
import { Point } from "@noble/ed25519";

const require = createRequire(import.meta.url);
const L = require("./anchor-program/scripts/devnet-lib.js");
const anchor = require("@coral-xyz/anchor");

const APP = process.env.APP_URL || "http://localhost:8000/app.html?chain=solana";
const PROFILE = process.env.UI_RECOVERY_PROFILE || "/tmp/wrapsynth-ui-recovery-profile";
const EVIDENCE_FILE = process.env.UI_RECOVERY_EVIDENCE ||
  path.join("anchor-program/devnet/devnet-ui-recovery-e2e-evidence.json");
const USER_FILE = path.join("anchor-program/devnet/ui-recovery-user.json");
const LP_FILE = path.join("anchor-program/devnet", process.env.UI_RECOVERY_LP_KEY || "dist-lp-2.json");
const AMOUNT_XMR = process.env.UI_RECOVERY_XMR || "0.0015";
const TIMEOUT_SECONDS = 1800;
const SECRET_RACE_GRACE_SECONDS = 900;
const LP_CLAIM_WINDOW_SECONDS = 14_400;

const phase = process.argv[2];
if (!["setup", "cancel", "claim", "status"].includes(phase)) {
  console.error("usage: node ui-recovery-browser-e2e.mjs setup|cancel|claim|status");
  process.exit(64);
}

const cfg = JSON.parse(fs.readFileSync("anchor-program/devnet/devnet-config.json", "utf8"));
const admin = L.adminKeypair();
const program = L.loadProgram(admin);
const lp = L.loadKeypair(LP_FILE);
const vault = L.findPda([L.VAULT_SEED, lp.publicKey.toBuffer()]);
const globalState = new PublicKey(cfg.globalState);
const marketPool = new PublicKey(cfg.market.pool);
const wsxmrMint = new PublicKey(cfg.wsxmrMint);
const collateralMint = new PublicKey(cfg.collateralMint);
const programCollateralVault = new PublicKey(cfg.programCollateralVault);
const wsAta = (owner) => getAssociatedTokenAddressSync(wsxmrMint, owner, true, TOKEN_2022_PROGRAM_ID);
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readEvidence() {
  return fs.existsSync(EVIDENCE_FILE)
    ? JSON.parse(fs.readFileSync(EVIDENCE_FILE, "utf8"))
    : { startedAt: new Date().toISOString(), cluster: "devnet", vault: vault.toBase58(), mints: [], steps: {}, pageErrors: [] };
}
function writeEvidence(ev) {
  ev.updatedAt = new Date().toISOString();
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(ev, null, 2));
}
function loadOrCreateUser() {
  if (fs.existsSync(USER_FILE)) return L.loadKeypair(USER_FILE);
  const kp = anchor.web3.Keypair.generate();
  L.saveKeypair(USER_FILE, kp);
  return kp;
}
function makeSecret() {
  const secret = crypto.randomBytes(32);
  secret[31] &= 0x0f;
  let x = 0n;
  for (let i = 0; i < 32; i++) x |= BigInt(secret[i]) << BigInt(i * 8);
  const ed25519L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const pubKey = Buffer.from(Point.BASE.multiply(x % ed25519L).toRawBytes());
  return { secret, pubKey, commitment: Buffer.from(keccak_256(pubKey)) };
}
function mintAccounts(user, mintRequest) {
  return {
    caller: user.publicKey,
    vault,
    globalState,
    marketPool,
    mintRequest,
    initiatorReturns: L.findPda([L.PENDING_RETURNS_SEED, user.publicKey.toBuffer()]),
    wsxmrMint,
    recipientWsxmrAta: wsAta(user.publicKey),
    lpWsxmrAta: wsAta(lp.publicKey),
    collateralMint,
    vaultCollateralEscrow: L.findPda([L.VAULT_COLLATERAL_SEED, vault.toBuffer()]),
    collateralEscrow: programCollateralVault,
    collateralTokenProgram: require("@solana/spl-token").TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  };
}
async function chainStatus(pda) {
  const row = await program.account.mintRequest.fetch(new PublicKey(pda), "confirmed");
  return {
    status: Object.keys(row.status)[0],
    timeout: Number(row.timeout.toString()),
    lockedCollateral: row.lockedCollateral.toString(),
    initiator: row.initiator.toBase58(),
  };
}

async function installProvider(page, secret) {
  // page.evaluate runs in the main world (unlike addInitScript's isolated world),
  // so this dynamic self-origin import has the document base URL and satisfies CSP.
  await page.evaluate(async (secretKey) => {
    const sdk = await import("/js/solana/sdk.js?v=21");
    window.__e2eTxs = [];
    const kp = sdk.web3.Keypair.fromSecretKey(Uint8Array.from(secretKey));
    const record = (tx) => {
      const first = tx.signatures?.[0];
      const bytes = first instanceof Uint8Array ? first : first?.signature;
      if (bytes) window.__e2eTxs.push(Array.from(bytes));
      return tx;
    };
    const sign = (tx) => {
      if (typeof tx.partialSign === "function") tx.partialSign(kp);
      else tx.sign([kp]);
      return record(tx);
    };
    window.solana = {
      isPhantom: true,
      publicKey: kp.publicKey,
      connect: async () => ({ publicKey: kp.publicKey }),
      disconnect: async () => {},
      signTransaction: async (tx) => sign(tx),
      signAllTransactions: async (txs) => txs.map(sign),
    };
    window.__e2eProviderReady = true;
  }, secret);
  await page.waitForFunction(() => window.__e2eProviderReady && window.solana?.publicKey, undefined, { timeout: 30_000 });
}

async function openPage(secret, evidence) {
  const context = await chromium.launchPersistentContext(PROFILE, { headless: true });
  // The drill LP is deliberately not part of the public deployment manifest.
  // Intercept only this local browser's deployment JSON so the real production
  // frontend code discovers it exactly like a manifest-listed vault.
  await context.route("**/deployment.solana.json**", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.vaults = [...new Set([...(json.vaults || []), vault.toBase58()])];
    await route.fulfill({ response, json });
  });
  const page = await context.newPage();
  page._e2eConsole = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (text.startsWith("[solana]")) {
      page._e2eConsole.push(text.replace(/^\[solana\]\s*/, ""));
      if (page._e2eConsole.length > 500) page._e2eConsole.splice(0, page._e2eConsole.length - 500);
    }
  });
  page.on("pageerror", (e) => evidence.pageErrors.push(e.message.slice(0, 240)));
  console.log("opening frontend");
  await page.goto(APP, { waitUntil: "domcontentloaded", timeout: 60_000 });
  console.log("frontend document loaded; installing test wallet provider");
  await installProvider(page, secret);
  console.log("test wallet provider installed; waiting for workspace boot");
  await waitLogCount(page, "solana workspace ready", 1, 60_000, "workspace boot");
  console.log("workspace booted; connecting test wallet");
  await page.click("#connect-wallet", { timeout: 8000 }).catch(() => {});
  await page.click("#sol-connect-phantom", { timeout: 5000 }).catch(() => {});
  console.log("test wallet connect clicks issued");
  return { context, page };
}
const logText = (page) => (page._e2eConsole || []).join("\n");
async function waitLogCount(page, needle, count, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const n = ((await logText(page)).match(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || []).length;
    if (n >= count) return;
    await page.waitForTimeout(1500);
  }
  throw new Error(`${label}: timed out waiting for ${count}x '${needle}'. Log tail: ${(await logText(page)).slice(-500)}`);
}
async function browserTxSignatures(page) {
  const rows = await page.evaluate(() => window.__e2eTxs || []);
  return rows.map((bytes) => bs58.encode(Uint8Array.from(bytes)));
}
async function trackedMintKeys(page) {
  return page.evaluate(() => Object.keys(localStorage)
    .filter((k) => k.startsWith("sol-mint-"))
    .map((k) => ({ idHex: k.slice(9), ...(JSON.parse(localStorage.getItem(k) || "{}")) })));
}

async function setup() {
  const ev = readEvidence();
  ev.userKeyFile = USER_FILE;
  const user = loadOrCreateUser();
  ev.user = user.publicKey.toBase58();
  const bal = await L.conn.getBalance(user.publicKey);
  if (bal < 60_000_000) {
    const sig = await L.sendAndConfirm(new anchor.web3.Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: user.publicKey, lamports: 80_000_000 - bal }),
    ), [admin]);
    ev.steps.userFundingTx = sig;
  }

  const setShort = await L.rpcIx(program.methods.setMintTimeout(new anchor.BN(TIMEOUT_SECONDS)).accounts({
    lp: lp.publicKey,
    vault,
  }), [], lp);
  ev.steps.shortMintTimeoutTx = setShort;

  const { context, page } = await openPage(Array.from(user.secretKey), ev);
  try {
    console.log("browser connected; waiting for drill vault in frontend picker");
    await page.waitForSelector(`#sol-mint-vp-list .vp-option[data-address="${vault.toBase58()}"]`, { state: "attached", timeout: 180_000 });
    await page.click("#sol-mint-vp-selected");
    await page.waitForSelector(`#sol-mint-vp-list .vp-option[data-address="${vault.toBase58()}"]`, { state: "visible", timeout: 10_000 });
    await page.click(`#sol-mint-vp-list .vp-option[data-address="${vault.toBase58()}"]`);
    console.log("drill vault selected in frontend picker");
    const before = new Set((await trackedMintKeys(page)).map((x) => x.idHex));
    for (let i = 0; i < 2; i++) {
      await page.fill("#sol-mint-amount", AMOUNT_XMR);
      await page.waitForFunction(() => !document.getElementById("sol-start-mint")?.disabled, undefined, { timeout: 60_000 });
      await page.click("#sol-start-mint");
      console.log(`submitted browser mint ${i}; waiting for confirmation`);
      await waitLogCount(page, "mint initiated", i + 1, 120_000, `mint-${i}`);
      await page.waitForTimeout(2500);
      const rows = await trackedMintKeys(page);
      const created = rows.find((x) => !before.has(x.idHex) && !ev.mints.some((m) => m.idHex === x.idHex));
      if (!created?.pda) throw new Error(`browser did not persist mint ${i} recovery state`);
      ev.mints.push({
        ...created,
        label: i === 0 ? "keyCancelled" : "expiredReady",
        browserSetupTxs: await browserTxSignatures(page),
      });
      writeEvidence(ev);
    }
    if (ev.mints.length < 2) throw new Error("browser setup did not create two mints");

    for (const [i, mint] of ev.mints.entries()) {
      const lpSecret = makeSecret();
      const provideTx = await L.rpcIx(program.methods.provideLpKey(
        Array.from(lpSecret.pubKey), Array.from(lpSecret.pubKey), Array.from(lpSecret.commitment),
      ).accounts({
        lp: lp.publicKey,
        vault,
        globalState,
        marketPool,
        mintRequest: new PublicKey(mint.pda),
      }), [], lp);
      mint.lpProvideKeyTx = provideTx;
      console.log(`LP keyed ${mint.label}; disappearing now`);
      if (i === 1) {
        mint.lpSetReadyTx = await L.rpcIx(program.methods.setMintReady().accounts({
          lp: lp.publicKey,
          vault,
          globalState,
          marketPool,
          mintRequest: new PublicKey(mint.pda),
        }), [], lp);
      }
      Object.assign(mint, await chainStatus(mint.pda));
      writeEvidence(ev);
    }
    ev.steps.lpDisappearedAt = new Date().toISOString();
    ev.steps.note = "LP signed no transaction after provideLpKey/setMintReady; remaining user actions are permissionless";
  } finally {
    const restore = await L.rpcIx(program.methods.setMintTimeout(new anchor.BN(86_400)).accounts({
      lp: lp.publicKey,
      vault,
    }), [], lp).catch((e) => `restore failed: ${e.message}`);
    ev.steps.restoreMintTimeoutTx = restore;
    writeEvidence(ev);
    await context.close().catch(() => {});
  }
  writeEvidence(ev);
  console.log("UI recovery setup complete", JSON.stringify({ user: ev.user, mints: ev.mints.map((m) => [m.label, m.pda, m.status, m.timeout]) }));
}

async function cancel() {
  const ev = readEvidence();
  const user = L.loadKeypair(USER_FILE);
  if (ev.mints.length !== 2) throw new Error("setup evidence missing two mints");
  let cancelled = 0;
  let nextDue = null;
  for (const mint of ev.mints) {
    const st = await chainStatus(mint.pda);
    Object.assign(mint, st);
    if (["keyCancelled", "expiredReady", "cancelled", "completed"].includes(st.status)) continue;
    const required = st.status === "ready" ? st.timeout + SECRET_RACE_GRACE_SECONDS : st.timeout;
    const wait = required - now();
    if (wait > 0) {
      nextDue = Math.min(nextDue ?? required, required);
      continue;
    }
    mint.userCancelTx = await L.rpcIx(program.methods.cancelMint().accounts(
      mintAccounts(user, new PublicKey(mint.pda)),
    ), [], user);
    Object.assign(mint, await chainStatus(mint.pda));
    if (mint.label === "keyCancelled" && mint.status !== "keyCancelled") throw new Error(`unexpected status ${mint.status}`);
    if (mint.label === "expiredReady" && mint.status !== "expiredReady") throw new Error(`unexpected status ${mint.status}`);
    mint.refundOpenAt = mint.timeout + SECRET_RACE_GRACE_SECONDS;
    cancelled++;
    writeEvidence(ev);
  }
  if (!cancelled && !ev.mints.some((m) => ["keyCancelled", "expiredReady"].includes(m.status))) {
    throw new Error(`no mint cancellation due; next at ${nextDue ? new Date(nextDue * 1000).toISOString() : "unknown"}`);
  }
  ev.steps.cancelPhaseAt = new Date().toISOString();
  writeEvidence(ev);
  console.log("UI recovery cancel phase complete", JSON.stringify({
    cancelledNow: cancelled,
    mints: ev.mints.map((m) => [m.label, m.status, m.refundOpenAt ? new Date(m.refundOpenAt * 1000).toISOString() : null]),
  }));
}

async function claim() {
  const ev = readEvidence();
  const user = L.loadKeypair(USER_FILE);
  const refundable = [];
  let nextOpen = null;
  for (const mint of ev.mints) {
    Object.assign(mint, await chainStatus(mint.pda));
    const openAt = mint.timeout + SECRET_RACE_GRACE_SECONDS;
    mint.refundOpenAt = ["keyCancelled", "expiredReady"].includes(mint.status) ? openAt : mint.refundOpenAt;
    if (["keyCancelled", "expiredReady"].includes(mint.status) && now() >= openAt) refundable.push(mint);
    else if (["keyCancelled", "expiredReady"].includes(mint.status)) nextOpen = Math.min(nextOpen ?? openAt, openAt);
  }
  writeEvidence(ev);
  if (!refundable.length) {
    throw new Error(`no browser refund currently open${nextOpen ? `; next opens ${new Date(nextOpen * 1000).toISOString()}` : ""}`);
  }

  ev.steps.userSolBeforeClaimLamports ||= String(await L.conn.getBalance(user.publicKey, "confirmed"));
  writeEvidence(ev);
  const { context, page } = await openPage(Array.from(user.secretKey), ev);
  try {
    await page.waitForSelector("#sol-mint-refund-row:not(.hidden)", { timeout: 180_000 });
    for (let i = 0; i < refundable.length; i++) {
      await page.waitForFunction(() => {
        const row = document.getElementById("sol-mint-refund-row");
        const btn = document.getElementById("sol-claim-mint-refund");
        return row && !row.classList.contains("hidden") && btn && !btn.disabled;
      }, undefined, { timeout: 180_000 });
      const buttonText = await page.evaluate(() => document.getElementById("sol-claim-mint-refund")?.textContent || "");
      const beforeStatuses = [];
      for (const mint of refundable) beforeStatuses.push([mint.pda, (await chainStatus(mint.pda)).status]);
      await page.click("#sol-claim-mint-refund");
      await waitLogCount(page, "LP-failure refund claimed", i + 1, 120_000, `refund-${i}`);
      await page.waitForTimeout(5000);
      const afterStatuses = [];
      for (const mint of refundable) afterStatuses.push([mint.pda, (await chainStatus(mint.pda)).status]);
      const changed = afterStatuses.find(([pda, st], j) => st !== beforeStatuses[j][1]);
      if (!changed) throw new Error("no refundable mint transitioned after browser refund click");
      const mint = ev.mints.find((m) => m.pda === changed[0]);
      mint.browserRefundTxs = await browserTxSignatures(page);
      mint.browserRefundButtonText = buttonText;
      mint.statusAfterBrowserRefund = changed[1];
      writeEvidence(ev);
    }

    await page.waitForFunction(() => {
      const a = document.getElementById("sol-withdraw");
      const b = document.getElementById("withdraw-returns-btn");
      return (a && !a.classList.contains("hidden")) || (b && !b.classList.contains("hidden"));
    }, undefined, { timeout: 120_000 });
    await page.evaluate(() => {
      const a = document.getElementById("sol-withdraw");
      const b = document.getElementById("withdraw-returns-btn");
      ((a && !a.classList.contains("hidden")) ? a : b)?.click();
    });
    await waitLogCount(page, "withdrew", 1, 120_000, "withdraw");
    // SOL and collateral returns are separate wallet transactions. Wait for the
    // on-chain pending-returns ledger itself to empty instead of treating the
    // first log line as the whole withdrawal.
    const pendingPda = L.findPda([L.PENDING_RETURNS_SEED, user.publicKey.toBuffer()]);
    const withdrawDeadline = Date.now() + 120_000;
    for (;;) {
      const pendingNow = await program.account.pendingReturns.fetch(pendingPda, "confirmed");
      if (pendingNow.collateralAmount.toString() === "0" && pendingNow.solAmount.toString() === "0") break;
      if (Date.now() > withdrawDeadline) throw new Error(`pending returns not empty after withdraw: collateral=${pendingNow.collateralAmount} sol=${pendingNow.solAmount}`);
      await sleep(2000);
    }
    ev.steps.browserWithdrawTxs = await browserTxSignatures(page);
    ev.steps.userSolAfterWithdrawLamports = String(await L.conn.getBalance(user.publicKey, "confirmed"));

    for (const mint of ev.mints) {
      Object.assign(mint, await chainStatus(mint.pda));
      mint.signatures = (await L.conn.getSignaturesForAddress(new PublicKey(mint.pda), { limit: 10 }, "finalized")).map((x) => x.signature);
    }
    const pending = await program.account.pendingReturns.fetch(L.findPda([L.PENDING_RETURNS_SEED, user.publicKey.toBuffer()]));
    ev.final = {
      statuses: ev.mints.map((m) => [m.label, m.status]),
      pendingCollateralAfterWithdraw: pending.collateralAmount.toString(),
      pendingSolAfterWithdraw: pending.solAmount.toString(),
      userSolBeforeClaimLamports: ev.steps.userSolBeforeClaimLamports,
      userSolAfterWithdrawLamports: ev.steps.userSolAfterWithdrawLamports,
      userSolDeltaLamports: ev.steps.userSolAfterWithdrawLamports && ev.steps.userSolBeforeClaimLamports
        ? (BigInt(ev.steps.userSolAfterWithdrawLamports) - BigInt(ev.steps.userSolBeforeClaimLamports)).toString()
        : null,
      finishedAt: new Date().toISOString(),
    };
    const complete = ev.mints.every((m) => m.status === "cancelled") && pending.collateralAmount.toString() === "0";
    ev.verdict = complete ? "PASS" : "PENDING";
    writeEvidence(ev);
    console.log(complete ? "UI RECOVERY BROWSER E2E PASS" : "UI recovery browser claim phase complete (PENDING)", JSON.stringify(ev.final));
  } finally {
    writeEvidence(ev);
    await context.close().catch(() => {});
  }
}

async function status() {
  const ev = readEvidence();
  for (const mint of ev.mints || []) Object.assign(mint, await chainStatus(mint.pda));
  writeEvidence(ev);
  console.log(JSON.stringify({ now: new Date().toISOString(), mints: ev.mints.map((m) => ({ label: m.label, pda: m.pda, status: m.status, timeout: m.timeout, refundOpenAt: m.refundOpenAt })) }, null, 2));
}

try {
  if (phase === "setup") await setup();
  if (phase === "cancel") await cancel();
  if (phase === "claim") await claim();
  if (phase === "status") await status();
  // Playwright's persistent Chromium can otherwise keep the pipe open after the
  // one-shot phase has finished, blocking later phases from reusing the profile.
  setImmediate(() => process.exit(process.exitCode || 0));
} catch (e) {
  const ev = readEvidence();
  ev.verdict = "FAIL";
  ev.error = e.message;
  writeEvidence(ev);
  console.error("UI RECOVERY BROWSER E2E FAIL:", e.message || e);
  process.exitCode = 1;
}
