// Browser-level co-LP e2e against the live devnet deployment.
//
// Drives the REAL frontend (http://localhost:8000/app.html?chain=solana) in
// headless Chromium with injected Phantom-compatible providers backed by the
// smoke-user and smoke-lp devnet keypairs. Proves the full browser path:
//   user connects → opens on-chain co-LP request (wsXMR escrowed)
//   LP connects → sees the request → fulfills with collateral leg
//   user → unwinds the active position
// On-chain state is verified independently after each step and written to
// anchor-program/devnet/devnet-browser-e2e-evidence.json.
//
// Run:  cd solana && node colp-browser-e2e.mjs
// Requires frontend/serve.mjs on :8000.

import { chromium } from "playwright";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import anchor from "@coral-xyz/anchor";
import fs from "fs";

const RPC = "https://api.devnet.solana.com";
const APP = "http://localhost:8000/app.html?chain=solana";
const userKp = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(fs.readFileSync("anchor-program/devnet/smoke-user.json")),
  ),
);
const lpKp = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(fs.readFileSync("anchor-program/devnet/smoke-lp.json")),
  ),
);
const idl = JSON.parse(
  fs.readFileSync("anchor-program/target/idl/wrapsynth_vault_manager.json"),
);
const VAULT = "CVAjXrqF8FApvDFMhuqXgBGhS8prseKgsF6wHucqzqz9";
const AMOUNT_WSXMR = "0.05";

const evidence = {
  startedAt: new Date().toISOString(),
  cluster: "devnet",
  user: userKp.publicKey.toBase58(),
  lp: lpKp.publicKey.toBase58(),
  vault: VAULT,
  steps: {},
  pageErrors: [],
};
const fail = (msg) => {
  evidence.error = msg;
  finish(1);
};
let browser;
async function finish(code) {
  evidence.finishedAt = new Date().toISOString();
  fs.writeFileSync(
    "anchor-program/devnet/devnet-browser-e2e-evidence.json",
    JSON.stringify(evidence, null, 2),
  );
  try {
    await browser?.close();
  } catch {}
  console.log(
    code === 0 ? "BROWSER-E2E PASS" : "BROWSER-E2E FAIL",
    evidence.error || "",
  );
  process.exit(code);
}

const providerInit = (secret) => {
  window.__e2eReady = (async () => {
    const sdk = await import("/js/solana/sdk.js?v=3");
    const kp = sdk.web3.Keypair.fromSecretKey(Uint8Array.from(secret));
    window.solana = {
      isPhantom: true,
      publicKey: kp.publicKey,
      connect: async () => ({ publicKey: kp.publicKey }),
      disconnect: async () => {},
      signTransaction: async (tx) => {
        tx.partialSign(kp);
        return tx;
      },
      signAllTransactions: async (txs) =>
        txs.map((t) => {
          t.partialSign(kp);
          return t;
        }),
    };
  })();
};

async function openPage(br, secret, label) {
  const ctx = await br.newContext();
  await ctx.addInitScript(providerInit, secret);
  const page = await ctx.newPage();
  page.on("pageerror", (e) =>
    evidence.pageErrors.push(`${label}: ${e.message.slice(0, 200)}`),
  );
  await page.goto(APP, { waitUntil: "networkidle", timeout: 60000 });
  // Connect: the workspace connect button is wired to the injected provider.
  await page.click("#connect-wallet", { timeout: 15000 }).catch(() => {});
  await page.click("#sol-connect-phantom", { timeout: 4000 }).catch(() => {});
  return page;
}

const logText = (page) =>
  page.evaluate(() => document.getElementById("sol-log")?.textContent || "");
async function waitLog(page, needle, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if ((await logText(page)).includes(needle)) return true;
    await page.waitForTimeout(1500);
  }
  throw new Error(
    `${label}: timed out waiting for log '${needle}'. Log tail: ${(await logText(page)).slice(-400)}`,
  );
}

async function scanChain() {
  const conn = new Connection(RPC, "confirmed");
  const provider = new anchor.AnchorProvider(
    conn,
    {
      publicKey: PublicKey.unique(),
      signTransaction: async (t) => t,
      signAllTransactions: async (t) => t,
    },
    {},
  );
  const program = new anchor.Program(idl, provider);
  const [reqs, poss] = await Promise.all([
    program.account.coLpRequest.all(),
    program.account.coLpPosition.all(),
  ]);
  const sigsFor = async (pk) =>
    (await conn.getSignaturesForAddress(pk, { limit: 3 })).map(
      (s) => s.signature,
    );
  return { reqs, poss, sigsFor };
}

try {
  console.log("launching chromium…");
  browser = await chromium.launch();
  const userSecret = Array.from(userKp.secretKey);
  const lpSecret = Array.from(lpKp.secretKey);

  // ── Step 1: user opens a co-LP request in the browser ────────────────────
  console.log("[1/3] user browser: request co-LP");
  const up = await openPage(browser, userSecret, "user");
  // Wait for vault discovery to finish (picker shows the manifest vault).
  await up.waitForFunction(
    () => document.getElementById("sol-status")?.textContent === "—",
    undefined,
    { timeout: 90000 },
  );
  await up.click('#sol-tabs .tab[data-sol-tab="colp"]');
  await up.waitForTimeout(1500);
  await up.fill("#sol-colp-amount", AMOUNT_WSXMR);
  await up.waitForTimeout(2500); // quote + button enable
  const btnState = await up.evaluate(() => ({
    disabled: document.getElementById("sol-colp-open")?.disabled,
    text: document.getElementById("sol-colp-open")?.textContent,
    quote: document.getElementById("sol-colp-quote")?.textContent,
  }));
  console.log("  open-button state:", JSON.stringify(btnState));
  evidence.steps.quote = btnState;
  if (btnState.disabled)
    throw new Error(
      "co-LP open button stayed disabled: " + JSON.stringify(btnState),
    );
  const before = await scanChain();
  const beforeReqs = new Set(before.reqs.map((r) => r.publicKey.toBase58()));
  await up.click("#sol-colp-open");
  await waitLog(up, "co-LP request submitted", 120000, "user");
  await up.waitForTimeout(4000);
  const afterReq = await scanChain();
  const newReq = afterReq.reqs.find(
    (r) => !beforeReqs.has(r.publicKey.toBase58()),
  );
  if (!newReq) throw new Error("no new co-LP request account found on-chain");
  evidence.steps.request = {
    pda: newReq.publicKey.toBase58(),
    wsxmrAmount: newReq.account.wsxmrAmount.toString(),
    minCollateral: newReq.account.minCollateralAmount.toString(),
    status: Object.keys(newReq.account.status)[0],
    signatures: await afterReq.sigsFor(newReq.publicKey),
  };
  console.log(
    "  request on-chain:",
    evidence.steps.request.pda,
    "status",
    evidence.steps.request.status,
  );
  if (evidence.steps.request.status !== "requested")
    throw new Error("request status is not requested");

  // ── Step 2: LP fulfills the request in the browser ───────────────────────
  console.log("[2/3] LP browser: fulfill request");
  const lp = await openPage(browser, lpSecret, "lp");
  await lp.waitForFunction(
    () => document.getElementById("sol-status")?.textContent === "—",
    undefined,
    { timeout: 90000 },
  );
  await lp.click('#sol-tabs .tab[data-sol-tab="colp"]');
  await lp.click("#sol-colp-refresh");
  await lp.waitForSelector('button[data-colp-action="fulfill"]', {
    timeout: 60000,
  });
  await lp.click('button[data-colp-action="fulfill"]');
  await waitLog(lp, "fulfilled co-LP request", 120000, "lp");
  await lp.waitForTimeout(4000);
  const afterFul = await scanChain();
  const reqAfter = afterFul.reqs.find(
    (r) => r.publicKey.toBase58() === evidence.steps.request.pda,
  );
  const newPos = afterFul.poss
    .filter(
      (p) =>
        p.account.user.toBase58() === userKp.publicKey.toBase58() &&
        p.account.active,
    )
    .sort(
      (a, b) =>
        Number(b.account.positionNonce) - Number(a.account.positionNonce),
    )[0];
  if (!newPos)
    throw new Error("no active co-LP position for user after fulfill");
  evidence.steps.fulfill = {
    positionPda: newPos.publicKey.toBase58(),
    liquidity: newPos.account.liquidity.toString(),
    collateralOriginal: newPos.account.collateralOriginal.toString(),
    wsxmrOriginal: newPos.account.wsxmrOriginal.toString(),
    requestStatus: reqAfter
      ? Object.keys(reqAfter.account.status)[0]
      : "closed/missing",
    signatures: await afterFul.sigsFor(newPos.publicKey),
  };
  console.log("  position active:", evidence.steps.fulfill.positionPda);

  // ── Step 3: user unwinds the position in the browser ─────────────────────
  console.log("[3/3] user browser: unwind position");
  await up.click("#sol-colp-refresh");
  await up.waitForSelector('button[data-colp-action="unwind"]', {
    timeout: 60000,
  });
  await up.click('button[data-colp-action="unwind"]');
  await waitLog(up, "unwound co-LP position", 120000, "user");
  await up.waitForTimeout(4000);
  const afterUnw = await scanChain();
  const posAfter = afterUnw.poss.find(
    (p) => p.publicKey.toBase58() === evidence.steps.fulfill.positionPda,
  );
  evidence.steps.unwind = {
    positionStillActive: posAfter ? !!posAfter.account.active : false,
    positionPresent: !!posAfter,
  };
  if (posAfter && posAfter.account.active)
    throw new Error("position still active after unwind");
  console.log(
    "  position unwound; active flag:",
    evidence.steps.unwind.positionStillActive,
  );

  await finish(0);
} catch (e) {
  console.error(e);
  evidence.error = e.message;
  await finish(1);
}
