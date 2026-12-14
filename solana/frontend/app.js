// app.js — WrapSynth Solana devnet frontend.
// Mint/burn flows against the deployed devnet program via the shared client.
// Fully headless-LP compatible: deposit addresses are derived locally from
// on-chain keys; the LP daemon only watches chain state and Monero.

import { PublicKey, SystemProgram, ComputeBudgetProgram, Transaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountInstruction,
  getAccount,
} from '@solana/spl-token';
import BN from 'bn.js';
import * as ed from '@noble/ed25519';
import { keccak_256 } from '@noble/hashes/sha3';
import {
  cfg, conn, program, attachWallet, walletTx, sendWalletTransaction, confirm, fetchRetry,
  vaultPda, pendingReturns, collateralAccounts, nextNonce,
  listVaults, scanMintsForUser, scanBurnsForUser, pdas, accounts, secrets,
  SECRET_REVEAL_SAFETY_MARGIN_SECONDS,
} from './browserClient.js';

const $ = (id) => document.getElementById(id);
const CU = (u) => ComputeBudgetProgram.setComputeUnitLimit({ units: u });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusName = accounts.statusName;


// ── Local Monero deposit-address derivation ─────────────────────────────────
// The LP posts its public keys in the mint-request account. No LP HTTP service
// is involved: the browser derives the same LP-viewable deposit address the
// headless daemon scans.
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_BLOCK = 8;
const B58_ENCODED_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11];
const bytesHex = (arr) => Array.from(arr || [], (b) => b.toString(16).padStart(2, '0')).join('');
const isZero32 = (arr) => !arr || arr.length !== 32 || Array.from(arr).every((b) => b === 0);
function base58Encode(data) {
  const encodeBlock = (block) => {
    let num = 0n;
    for (const b of block) num = num * 256n + BigInt(b);
    let out = '';
    while (num > 0n) { const r = num % 58n; num /= 58n; out = B58_ALPHABET[Number(r)] + out; }
    while (out.length < B58_ENCODED_SIZES[block.length]) out = '1' + out;
    return out;
  };
  let out = '';
  for (let i = 0; i < data.length; i += B58_BLOCK) out += encodeBlock(data.slice(i, i + B58_BLOCK));
  return out;
}
function deriveMoneroAddress(publicSpendKey, publicViewKey) {
  const data = new Uint8Array(69);
  data[0] = 0x12; // mainnet — the swap keys/addresses are real Monero even on Solana devnet
  data.set(publicSpendKey, 1);
  data.set(publicViewKey, 33);
  const checksum = keccak_256(data).slice(0, 4);
  const full = new Uint8Array(73);
  full.set(data); full.set(checksum, 69);
  return base58Encode(full);
}
async function computeDepositAddress(userPub, lpSpendPub, lpViewPub) {
  const combinedSpend = ed.ExtendedPoint.fromHex(Uint8Array.from(userPub))
    .add(ed.ExtendedPoint.fromHex(Uint8Array.from(lpSpendPub))).toRawBytes();
  return deriveMoneroAddress(combinedSpend, Uint8Array.from(lpViewPub));
}

let wallet = null;         // injected provider (window.solana)
let myVault = null;        // { pda, account }
const log = (msg) => { const el = $('log'); el.textContent += `[${new Date().toLocaleTimeString()}] ${msg}\n`; el.scrollTop = el.scrollHeight; };

// ── Wallet ──────────────────────────────────────────────────────────────────
$('connect').onclick = async () => {
  const prov = window.solana;
  if (!prov?.isPhantom) return alert('Phantom not found — install it and point it at devnet');
  await prov.connect();
  wallet = prov;
  attachWallet(wallet);
  $('connect').textContent = wallet.publicKey.toBase58().slice(0, 4) + '…' + wallet.publicKey.toBase58().slice(-4);
  $('connect').disabled = true;
  log(`connected ${wallet.publicKey.toBase58()}`);
  await refreshAll();
  watchRequests();
};

$('airdrop').onclick = async () => {
  if (!wallet) return;
  try {
    const sig = await conn.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
    await confirm(sig);
    log('airdrop: +1 SOL');
    await refreshAll();
  } catch (e) { log('airdrop failed: ' + e.message); }
};

const ataOf = (mint, owner) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
const tokenBal = async (ata) => getAccount(conn, ata, undefined, TOKEN_2022_PROGRAM_ID).then((a) => BigInt(a.amount.toString())).catch(() => 0n);
async function ensureAta(mint, owner) {
  const ata = ataOf(mint, owner);
  if (!(await conn.getAccountInfo(ata))) {
    const tx = new Transaction().add(createAssociatedTokenAccountInstruction(
      wallet.publicKey, ata, owner, mint, TOKEN_2022_PROGRAM_ID));
    const sig = await sendWalletTransaction(tx, wallet);
    await confirm(sig);
  }
  return ata;
}

// ── Vault + balances ────────────────────────────────────────────────────────
async function refreshVaults() {
  const vaults = await listVaults();
  const sel = $('vaultSel');
  sel.innerHTML = '';
  // Capture the user's current pick BEFORE re-render — after innerHTML='' the
  // browser auto-selects option[0], which is NOT a real user choice.
  const prev = sel.value;
  for (const { publicKey: pda, account: v } of vaults) {
    const opt = document.createElement('option');
    opt.value = pda.toBase58();
    opt.textContent = `${pda.toBase58().slice(0, 8)}… lp:${v.lpAddress.toBase58().slice(0, 8)}… debt:${Number(v.normalizedDebt) / 1e8}`;
    sel.appendChild(opt);
  }
  if (!vaults.length) { await refreshVault(); return; }
  const has = (x) => x && vaults.some((v) => v.publicKey.toBase58() === x);
  sel.value = has(prev) ? prev : vaults[0].publicKey.toBase58();
  await refreshVault();
}

$('vaultSel').onchange = refreshVault;
$('refreshVaults').onclick = refreshVaults;

async function refreshVault() {
  const pdaStr = $('vaultSel').value;
  if (!pdaStr) return;
  const pda = new PublicKey(pdaStr);
  const v = await fetchRetry(() => program.account.vault.fetch(pda)).catch(() => null);
  if (!v) return;
  myVault = { pda, account: v };
  $('vaultStats').textContent =
    `collateral ${Number(v.collateralAmount) / 1e8} QQQx · debt ${Number(v.normalizedDebt) / 1e8} wsXMR · ` +
    `locked ${Number(v.lockedCollateral) / 1e8} · mint fee ${v.mintFeeBps / 100}% · burn reward ${v.burnRewardBps / 100}%`;
}

async function refreshAll() {
  if (!wallet) return;
  await refreshVaults();
  const sol = await conn.getBalance(wallet.publicKey);
  $('solBal').textContent = (sol / LAMPORTS_PER_SOL).toFixed(3) + ' SOL';
  $('wsxmrBal').textContent = (Number(await tokenBal(ataOf(cfg.wsxmrMint, wallet.publicKey))) / 1e8).toFixed(4) + ' wsXMR';
  const pr = pendingReturns(wallet.publicKey);
  const prAcc = await fetchRetry(() => program.account.pendingReturns.fetch(pr)).catch(() => null);
  $('pendingBal').textContent = prAcc
    ? `${Number(prAcc.collateralAmount) / 1e8} QQQx · ${Number(prAcc.solAmount) / LAMPORTS_PER_SOL} SOL`
    : 'no pending returns';
}

$('refresh').onclick = refreshAll;

// ── Mint flow ───────────────────────────────────────────────────────────────
const mintState = {}; // pda → {secret, pda, id}

$('mintBtn').onclick = async () => {
  if (!wallet || !myVault) return;
  const xmrAmt = BigInt(Math.round(parseFloat($('mintAmt').value) * 1e12)); // XMR 12-dec atomic
  if (xmrAmt <= 0n) return alert('bad amount');
  const vpda = myVault.pda;

  const secret = secrets.makeSecret();
  const id = pdas.mintRequestId(wallet.publicKey, vpda, xmrAmt, secret.commitment, await nextNonce());
  const pda = pdas.mintRequestPda(id, wallet.publicKey, program.programId);
  const idHex = Buffer.from(id).toString('hex');

  // pendingReturns must exist before settle paths credit it
  const pr = pendingReturns(wallet.publicKey);
  if (!(await conn.getAccountInfo(pr))) {
    log('creating pending-returns account…');
    await walletTx(program.methods.initializePendingReturns().accounts({
      owner: wallet.publicKey, pendingReturns: pr, systemProgram: SystemProgram.programId }), wallet);
  }

  log(`initiating mint: ${parseFloat($('mintAmt').value)} XMR → req ${idHex.slice(0, 8)}…`);
  $('mintStatus').textContent = 'initiating…';
  try {
    await walletTx(program.methods.initiateMint(
      new BN(xmrAmt.toString()), Array.from(secret.commitment),
      Array.from(secret.pubKey), Array.from(id),
      Number(myVault.account.mintFeeBps), new BN(myVault.account.mintGriefingDeposit.toString())
    ).accounts({
      initiator: wallet.publicKey, recipient: wallet.publicKey,
      vault: vpda, globalState: cfg.globalState, marketPool: cfg.marketPool, mintRequest: pda,
      griefingEscrow: cfg.solEscrow,
      initiatorPendingReturns: pr,
      systemProgram: SystemProgram.programId,
    }), wallet);
  } catch (e) { $('mintStatus').textContent = 'failed'; log('initiate failed: ' + e.message); return; }

  mintState[idHex] = { secret, pda, id };
  localStorage.setItem('mint-' + idHex, JSON.stringify({ secret: Buffer.from(secret.secret).toString('hex'), pda: pda.toBase58() }));
  log('mint initiated — headless LP daemon should pick it up shortly');
  trackMint(idHex);
};

async function trackMint(idHex) {
  const st = mintState[idHex];
  for (let i = 0; i < 600; i++) {
    await sleep(3000);
    let req = null;
    try { req = await program.account.mintRequest.fetch(st.pda); } catch {}
    const status = req && statusName(req.status);
    let addr = null;
    if (req && !isZero32(req.lpPublicSpendKey) && !isZero32(req.lpPublicViewKey)) {
      try {
        addr = await computeDepositAddress(req.userPublicKey, req.lpPublicSpendKey, req.lpPublicViewKey);
      } catch (e) { log('deposit address derivation failed: ' + e.message); }
    }
    $('mintStatus').textContent =
      `status: ${status || '?'}${addr ? ` · deposit XMR to ${addr.slice(0, 16)}…` : ''}`;

    if (status === 'ready' && !st.revealed) {
      const nowSec = Math.floor(Date.now() / 1000);
      const timeoutSec = Number(req.timeout?.toString?.() ?? req.timeout ?? 0);
      if (timeoutSec && nowSec >= timeoutSec - SECRET_REVEAL_SAFETY_MARGIN_SECONDS) {
        $('mintStatus').textContent = 'expired — your XMR is recoverable; do not reveal the secret now';
        log(`mint ${idHex.slice(0, 8)} reveal window expired — refusing late reveal`);
        continue;
      }
      st.revealed = true;
      log('mint ready — revealing secret on-chain');
      await walletTx(program.methods.revealSecret(Array.from(st.secret.secret))
        .preInstructions([CU(400_000)])
        .accounts({ caller: wallet.publicKey, mintRequest: st.pda }), wallet, {
          secretBearing: true,
          secretDeadlineUnix: timeoutSec,
        })
        .then(() => log('secret revealed'))
        .catch((e) => { st.revealed = false; log('reveal failed: ' + e.message); });
    }
    if (status === 'completed') {
      $('mintStatus').textContent = 'completed — wsXMR delivered';
      log(`mint ${idHex.slice(0, 8)} completed`);
      await refreshAll();
      return;
    }
    if (['cancelled', 'keyCancelled', 'expiredReady'].includes(status)) {
      $('mintStatus').textContent = 'resolved: ' + status;
      log(`mint ${idHex.slice(0, 8)} resolved as ${status}`);
      return;
    }
  }
}

// ── Burn flow ───────────────────────────────────────────────────────────────
const burnState = {};

$('burnBtn').onclick = async () => {
  if (!wallet || !myVault) return;
  const wsxmrAmt = BigInt(Math.round(parseFloat($('burnAmt').value) * 1e8));
  if (wsxmrAmt <= 0n) return alert('bad amount');
  if (wsxmrAmt < 1_000_000n) return alert('below protocol minimum: 0.01 wsXMR');
  const bal = await tokenBal(ataOf(cfg.wsxmrMint, wallet.publicKey));
  if (wsxmrAmt > bal) return alert(`insufficient wsXMR — balance ${Number(bal) / 1e8}`);
  const vpda = myVault.pda;
  const userAta = await ensureAta(cfg.wsxmrMint, wallet.publicKey);

  const secret = secrets.makeSecret();
  const id = pdas.burnRequestId(wallet.publicKey, vpda, wsxmrAmt, await nextNonce());
  const pda = pdas.burnRequestPda(id, wallet.publicKey, program.programId);
  const idHex = Buffer.from(id).toString('hex');

  log(`requesting burn: ${$('burnAmt').value} wsXMR → req ${idHex.slice(0, 8)}…`);
  $('burnStatus').textContent = 'requesting…';
  try {
    await walletTx(program.methods.requestBurn(
      new BN(wsxmrAmt.toString()), Array.from(secret.commitment),
      Array.from(secret.pubKey), Array.from(secret.pubKey), Array.from(id),
      Number(myVault.account.burnRewardBps)
    ).accounts({
      user: wallet.publicKey, vault: vpda, globalState: cfg.globalState, marketPool: cfg.marketPool, burnRequest: pda,
      userPendingReturns: pendingReturns(wallet.publicKey),
      wsxmrMint: cfg.wsxmrMint, userWsxmrAta: userAta,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), wallet);
  } catch (e) {
    if (!/InvalidBurnRequest|0x1778/.test(e.message)) {
      $('burnStatus').textContent = 'failed'; log('burn request failed: ' + e.message); return;
    }
    // nonce raced another tx — retry once with a fresh nonce
    log('nonce raced — retrying with fresh request id');
    const id2 = pdas.burnRequestId(wallet.publicKey, vpda, wsxmrAmt, await nextNonce());
    const pda2 = pdas.burnRequestPda(id2, wallet.publicKey, program.programId);
    try {
      await walletTx(program.methods.requestBurn(
        new BN(wsxmrAmt.toString()), Array.from(secret.commitment),
        Array.from(secret.pubKey), Array.from(secret.pubKey), Array.from(id2),
        Number(myVault.account.burnRewardBps)
      ).accounts({
        user: wallet.publicKey, vault: vpda, globalState: cfg.globalState, marketPool: cfg.marketPool, burnRequest: pda2,
        userPendingReturns: pendingReturns(wallet.publicKey),
        wsxmrMint: cfg.wsxmrMint, userWsxmrAta: userAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }), wallet);
      burnState[Buffer.from(id2).toString('hex')] = { secret, pda: pda2, id: id2 };
      const idHex = Buffer.from(id2).toString('hex');
      log('burn requested — waiting for LP proposal');
      trackBurn(idHex);
      return;
    } catch (e2) { $('burnStatus').textContent = 'failed'; log('burn retry failed: ' + e2.message); return; }
  }

  burnState[idHex] = { secret, pda, id };
  localStorage.setItem('burn-' + idHex, JSON.stringify({ secret: Buffer.from(secret.secret).toString('hex'), pda: pda.toBase58() }));
  log('burn requested — waiting for LP proposal');
  trackBurn(idHex);
};

async function trackBurn(idHex) {
  const st = burnState[idHex];
  for (let i = 0; i < 600; i++) {
    await sleep(3000);
    let req = null;
    try { req = await program.account.burnRequest.fetch(st.pda); } catch {}
    const status = req && statusName(req.status);
    $('burnStatus').textContent = 'status: ' + (status || '?');

    if (status === 'proposed' && !st.proposalNotified) {
      st.proposalNotified = true;
      log('LP proposed — verify the exact XMR payment independently before confirming; automatic confirmation is disabled');
    }
    if (status === 'completed') {
      $('burnStatus').textContent = 'completed — collateral reward pending';
      log(`burn ${idHex.slice(0, 8)} completed — claim from pending returns`);
      await refreshAll();
      return;
    }
    if (['slashed', 'cancelled'].includes(status)) {
      $('burnStatus').textContent = 'resolved: ' + status;
      return;
    }
  }
}

// ── Pending returns ─────────────────────────────────────────────────────────
$('withdrawBtn').onclick = async () => {
  if (!wallet) return;
  const pr = pendingReturns(wallet.publicKey);
  const acc = await conn.getAccountInfo(pr);
  if (!acc) return alert('no pending returns account');
  const prAcc = await program.account.pendingReturns.fetch(pr);
  const hasCol = BigInt(prAcc.collateralAmount.toString()) > 0n;
  const hasSol = BigInt(prAcc.solAmount.toString()) > 0n;
  if (!hasCol && !hasSol) return alert('nothing to withdraw');

  if (hasSol) {
    await walletTx(program.methods.withdrawSolReturns().accounts({
      owner: wallet.publicKey, pendingReturns: pr, globalState: cfg.globalState,
      solEscrow: cfg.solEscrow, systemProgram: SystemProgram.programId,
    }), wallet).then(() => log('withdrew SOL returns')).catch((e) => log('sol withdraw failed: ' + e.message));
  }
  if (hasCol) {
    const userColAta = await ensureAta(cfg.collateralMint, wallet.publicKey, TOKEN_PROGRAM_ID);
    await walletTx(program.methods.withdrawCollateralReturns().accounts({
      owner: wallet.publicKey, pendingReturns: pr, globalState: cfg.globalState,
      collateralMint: cfg.collateralMint,
      collateralEscrow: cfg.programCollateralVault,
      ownerCollateralAta: userColAta,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    }), wallet).then(() => log('withdrew collateral returns')).catch((e) => log('collateral withdraw failed: ' + e.message));
  }
  await refreshAll();
};

// ── Request history ─────────────────────────────────────────────────────────
async function watchRequests() {
  const render = async () => {
    if (!wallet) return;
    try {
      const [mints, burns] = await Promise.all([
        scanMintsForUser(wallet.publicKey),
        scanBurnsForUser(wallet.publicKey),
      ]);
      const rows = [
        ...mints.map((r) => ({ type: 'mint', status: statusName(r.account.status), amt: Number(r.account.xmrAmount) / 1e12 + ' XMR', pda: r.publicKey })),
        ...burns.map((r) => ({ type: 'burn', status: statusName(r.account.status), amt: Number(r.account.wsxmrAmount) / 1e8 + ' wsXMR', pda: r.publicKey })),
      ];
      $('history').innerHTML = rows.length
        ? rows.map((r) => `<tr><td>${r.type}</td><td>${r.amt}</td><td>${r.status}</td><td>${r.pda.toBase58().slice(0, 12)}…</td></tr>`).join('')
        : '<tr><td colspan="4">no requests yet</td></tr>';
    } catch (e) { /* throttled — retry next pass */ }
  };
  render();
  setInterval(render, 30000);
}

// recover in-flight requests after reload
for (let i = 0; i < localStorage.length; i++) {
  const k = localStorage.key(i);
  try {
    if (k.startsWith('mint-')) {
      const { secret, pda } = JSON.parse(localStorage.getItem(k));
      const id = k.slice(5);
      mintState[id] = { secret: { secret: Buffer.from(secret, 'hex') }, pda: new PublicKey(pda) };
      trackMint(id);
    } else if (k.startsWith('burn-')) {
      const { secret, pda } = JSON.parse(localStorage.getItem(k));
      burnState[k.slice(5)] = { secret, pda: new PublicKey(pda) };
    }
  } catch {}
}
