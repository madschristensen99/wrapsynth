// recover.js — standalone WrapSynth user recovery client.
//
// Independent of any WrapSynth backend, hosted frontend, or domain: talks
// directly to Solana JSON-RPC. Everything a user needs to understand and
// exercise their on-chain recovery rights.
//
//   node recover.js inspect  <ownerBase58|keypair.json> [--json]
//       Scan all protocol state owned by the user: mint/burn/co-LP requests,
//       co-LP positions, pending returns, wsXMR balance — with the recovery
//       actions currently available for each item.
//   node recover.js export   <owner> [--out file]
//       Write a self-contained recovery JSON: request ids, PDAs, deadlines,
//       on-chain revealed secrets, vault nonces. Request accounts are permanent
//       protocol nullifiers (they cannot be closed), so the on-chain evidence
//       persists — the export is your offline pre-reveal secret record.
//   node recover.js withdraw <keypair.json>
//       Claim pending SOL + collateral returns to the owner wallet.
//   node recover.js settle   <keypair.json> [--take-collateral] [--burn-secret-file path]
//       Execute every mint/burn exit currently due for the owner. Burn secrets
//       are read only from the file — never from command-line arguments.
//
// Env: DEVNET_CONFIG (cluster config path) · GPA_URL · SOLANA_RPC_URL override
// No telemetry, no external services, no private key material leaves the machine.

import fs from 'fs';
import { Connection, PublicKey } from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { WrapSynthClient, accounts, wsol, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, SystemProgram } from '../client/client.js';
import { loadKeypair } from '../client/config.js';

const bi = (x) => BigInt(x?.toString?.() ?? x ?? 0);
const statusName = (s) => accounts.statusName(s) || 'unknown';
const hex = (buf) => Buffer.from(buf || []).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const [,, cmd, target, ...rest] = process.argv;
const outFlag = rest.indexOf('--out');
const outPath = outFlag >= 0 ? rest[outFlag + 1] : null;
const JSON_OUT = rest.includes('--json');
const TAKE_COLLATERAL = rest.includes('--take-collateral');
const secretFlag = rest.indexOf('--burn-secret-file');
const burnSecretPath = secretFlag >= 0 ? rest[secretFlag + 1] : null;

if (!cmd || !target || !['inspect', 'export', 'withdraw', 'settle'].includes(cmd)) {
  console.error('usage: node recover.js inspect|export <ownerBase58|keypair.json> [--json] [--out file]');
  console.error('       node recover.js withdraw <keypair.json>');
  console.error('       node recover.js settle <keypair.json> [--take-collateral] [--burn-secret-file path]');
  process.exit(64);
}

// ── Input resolution ────────────────────────────────────────────────────────
let owner, keypair = null, keypairPath = null;
if (target.endsWith('.json') || fs.existsSync(target)) {
  keypairPath = target;
  keypair = loadKeypair(target);
  owner = keypair.publicKey;
} else {
  owner = new PublicKey(target);
}

// The client needs any keypair to construct; for read-only commands the
// owner's own keypair or the default solana cli key is fine — nothing is signed.
const clientKey = keypairPath || `${process.env.HOME}/.config/solana/id.json`;
const c = WrapSynthClient.fromDevnet(clientKey, process.env.DEVNET_CONFIG);

// GPA failover — same reasoning as reconcile.js.
const gpaConn = new Connection(process.env.GPA_URL || 'https://api.devnet.solana.com', 'confirmed');
const gpa = gpaConn.getProgramAccounts.bind(gpaConn);
c.conn.getProgramAccounts = async (...args) => {
  let last;
  for (let i = 0; i < Number(process.env.GPA_RETRIES || 4); i++) {
    try { return await gpa(...args); } catch (e) { last = e; await sleep(Number(process.env.GPA_RETRY_DELAY_MS || 4000)); }
  }
  throw last;
};

// MintStatus: invalid/pending/keyProvided/ready/secretRevealed/completed/cancelled/keyCancelled/expiredReady
// (expiredReady is NON-terminal: a ready mint whose timeout lapsed, still resolving)
const TERMINAL_MINT = new Set(['completed', 'cancelled']);
// BurnStatus: invalid/requested/proposed/committed/completed/slashed/cancelled
const TERMINAL_BURN = new Set(['completed', 'slashed', 'cancelled']);
const fmt = (x, dec) => (Number(x) / 10 ** dec).toFixed(dec);
const ts = (unix) => unix > 0 ? new Date(unix * 1000).toISOString() : '—';
// Production values; test-lifecycle localnet drills may override them without
// weakening the defaults users get against devnet/mainnet.
const SECRET_RACE_GRACE_SECONDS = Number(process.env.SECRET_RACE_GRACE_SECONDS || 900);
const BURN_FINALIZE_GRACE_SECONDS = Number(process.env.BURN_FINALIZE_GRACE_SECONDS || 600);

function ataToken2022(mint, ownerKey) {
  return getAssociatedTokenAddressSync(mint, ownerKey, true, TOKEN_2022_PROGRAM_ID);
}
function ataCollateral(mint, ownerKey) {
  return getAssociatedTokenAddressSync(mint, ownerKey, true, TOKEN_PROGRAM_ID);
}
function ensureToken2022AtaIx(payer, mint, ownerKey) {
  return createAssociatedTokenAccountIdempotentInstruction(
    payer, ataToken2022(mint, ownerKey), ownerKey, mint, TOKEN_2022_PROGRAM_ID,
  );
}

// ── Scan ────────────────────────────────────────────────────────────────────
async function scanOwner() {
  const now = Math.floor(Date.now() / 1000);
  const [mintRows, burnRows, colpReqRows, colpPosRows, vaultRows] = await Promise.all([
    c.program.account.mintRequest.all(),
    c.program.account.burnRequest.all(),
    c.program.account.coLpRequest.all(),
    c.program.account.coLpPosition.all(),
    c.program.account.vault.all(),
  ]);
  const mine = (key) => key?.toBase58?.() === owner.toBase58();
  const vaultByPda = Object.fromEntries(vaultRows.map((r) => [r.publicKey.toBase58(), r.account]));

  const prPda = c.pendingReturns(owner);
  const prAcc = await c.program.account.pendingReturns.fetch(prPda).catch(() => null);
  const wsxmrAtas = await c.conn.getTokenAccountsByOwner(owner, { mint: c.wsxmrMint }).catch(() => ({ value: [] }));
  let wsxmrBalance = 0n;
  for (const a of wsxmrAtas.value) {
    // spl-token account layout: amount at offset 64 (8 bytes LE) — agnostic to token program.
    wsxmrBalance += a.account.data.readBigUInt64LE(64);
  }

  const mints = mintRows
    .filter((r) => mine(r.account.initiator) || mine(r.account.recipient))
    .map((r) => {
      const a = r.account;
      const status = statusName(a.status);
      const timeout = Number(a.timeout?.toString?.() ?? 0);
      const expired = timeout > 0 && timeout <= now && !TERMINAL_MINT.has(status);
      const refundOpen = timeout > 0 && now >= timeout + SECRET_RACE_GRACE_SECONDS;
      const actions = [];
      if (!TERMINAL_MINT.has(status)) {
        if (['pending', 'keyProvided'].includes(status) && expired) actions.push('cancelMint — reclaim griefing deposit + release locked collateral');
        if (status === 'ready' && refundOpen) actions.push('cancelMint — ready-mint timeout plus secret-race grace has passed');
        if (status === 'ready' && !expired) actions.push('finalizeMint — complete the mint with your secret before the timeout');
        if (status === 'secretRevealed') actions.push('finalizeMint — your secret is already on-chain; complete the mint');
        if (status === 'keyCancelled' && refundOpen) actions.push('reclaimParkedDeposit — LP never revealed; claim the parked collateral refund');
        if (status === 'expiredReady' && refundOpen) actions.push('sweepUnclaimedExpiredMint — LP never revealed; claim the expired-ready collateral refund');
        if (['keyCancelled', 'expiredReady'].includes(status) && !refundOpen) actions.push(`LP secret-claim window open until ${ts(timeout + SECRET_RACE_GRACE_SECONDS)}; refund opens afterward`);
      }
      return {
        pda: r.publicKey.toBase58(), status, expired,
        requestId: hex(a.requestId),
        vault: a.lpVault.toBase58(),
        xmrAmount: bi(a.xmrAmount).toString(),
        wsxmrAmount: bi(a.wsxmrAmount).toString(),
        timeout, timeoutIso: ts(timeout),
        griefingDeposit: bi(a.griefingDeposit).toString(),
        lockedCollateral: bi(a.lockedCollateral).toString(),
        revealedSecret: hex(a.revealed_secret ?? a.revealedSecret).replace(/^0+$/, '') || null,
        vaultMintNonce: bi(a.vaultMintNonce ?? a.vault_mint_nonce ?? 0).toString(),
        actions,
      };
    });

  const burns = burnRows
    .filter((r) => mine(r.account.user))
    .map((r) => {
      const a = r.account;
      const status = statusName(a.status);
      const deadline = Number(a.deadline?.toString?.() ?? 0);
      const expired = deadline > 0 && deadline <= now && !TERMINAL_BURN.has(status);
      const vault = vaultByPda[a.lpVault.toBase58()];
      const actions = [];
      const ABANDONED_CLAIM_WINDOW_SECONDS = 30 * 86400;
      const slashClaim = bi(a.auction_slash_claim ?? a.auctionSlashClaim ?? 0);
      const graceElapsed = expired && now >= deadline + BURN_FINALIZE_GRACE_SECONDS;
      const abandonedWindowOpen = expired && now < deadline + ABANDONED_CLAIM_WINDOW_SECONDS;
      if (!TERMINAL_BURN.has(status)) {
        if (status === 'requested' && expired) actions.push('abortBurn (re-mint wsXMR) or forceSettleBurn (par collateral) — LP never proposed before the deadline');
        if (status === 'proposed' && expired) actions.push('resolveDeclinedProposal (wsXMR refund) or settleDeclinedAtMarket (pool-price collateral with --take-collateral); both require your burn secret');
        if (status === 'committed' && graceElapsed) actions.push('claimSlashedCollateral — LP never finalized; slash claim pays par collateral to pending returns');
        if (a.abandoned) actions.push('abandoned burn — late claim or permissionless expiry path applies');
        if (vault?.kickActive) actions.push('vault kicked — burn obligations settle through auction/slash paths; see docs/AUCTION_LIQUIDATION.md');
      } else {
        // Terminal status does NOT mean terminal recovery rights:
        if (status === 'slashed' && slashClaim > 0n) actions.push('claimSlashedCollateral — auction slash claim still outstanding');
        if (status === 'cancelled' && a.abandoned && abandonedWindowOpen) actions.push('resolveDeclinedProposal — re-mint wsXMR (reveals your key half; LP can sweep the shared XMR back); expires 30 days after the deadline');
      }
      return {
        pda: r.publicKey.toBase58(), status, expired, abandoned: !!a.abandoned,
        requestId: hex(a.requestId),
        vault: a.lpVault.toBase58(),
        wsxmrAmount: bi(a.wsxmrAmount).toString(),
        xmrAmount: bi(a.xmrAmount).toString(),
        lockedCollateral: bi(a.lockedCollateral).toString(),
        rewardCollateral: bi(a.rewardCollateral).toString(),
        deadline, deadlineIso: ts(deadline),
        revealedSecret: hex(a.revealed_secret ?? a.revealedSecret).replace(/^0+$/, '') || null,
        userSecret: hex(a.user_secret ?? a.userSecret).replace(/^0+$/, '') || null,
        auctionSlashClaim: slashClaim.toString(),
        actions,
      };
    });

  const colpRequests = colpReqRows.filter((r) => mine(r.account.user)).map((r) => ({
    pda: r.publicKey.toBase58(),
    status: statusName(r.account.status),
    vault: r.account.vault.toBase58(),
    wsxmrAmount: bi(r.account.wsxmrAmount ?? 0).toString(),
    deadline: Number(r.account.deadline?.toString?.() ?? 0),
  }));
  const colpPositions = colpPosRows.filter((r) => mine(r.account.user) && r.account.active).map((r) => ({
    pda: r.publicKey.toBase58(),
    vault: r.account.vault.toBase58(),
    collateralOriginal: bi(r.account.collateralOriginal).toString(),
    wsxmrOriginal: bi(r.account.wsxmrOriginal).toString(),
    nonce: bi(r.account.nonce).toString(),
    actions: ['unwindCoLp — permissionless exit back to collateral+wsXMR at any time'],
  }));

  return {
    generatedAt: new Date().toISOString(),
    cluster: c.cfg.cluster ?? 'unknown',
    programId: c.programId.toBase58(),
    owner: owner.toBase58(),
    wsxmrMint: c.wsxmrMint.toBase58(),
    collateralMint: c.collateralMint.toBase58(),
    wsxmrBalanceRaw: wsxmrBalance.toString(),
    pendingReturns: prAcc ? {
      pda: prPda.toBase58(),
      collateralAmount: bi(prAcc.collateralAmount).toString(),
      solAmount: bi(prAcc.solAmount).toString(),
      actions: (bi(prAcc.collateralAmount) > 0n || bi(prAcc.solAmount) > 0n)
        ? ['withdraw — claim pending returns with: node recover.js withdraw <keypair>'] : [],
    } : null,
    mints, burns, colpRequests, colpPositions,
  };
}

// ── Commands ────────────────────────────────────────────────────────────────
if (cmd === 'inspect' || cmd === 'export') {
  const data = await scanOwner();
  if (cmd === 'export') {
    const file = outPath || `wrapsynth-recovery-${owner.toBase58().slice(0, 8)}-${Date.now()}.json`;
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    console.log(`recovery data written to ${file}`);
    console.log('NOTE: request accounts are permanent protocol nullifiers (they cannot be closed),');
    console.log('so on-chain revealed-secret evidence persists — but keep this file regardless:');
    console.log('it is the offline record of your pre-reveal secrets and recovery inputs.');
    process.exit(0);
  }
  if (JSON_OUT) { console.log(JSON.stringify(data, null, 2)); process.exit(0); }

  console.log(`WRAPSYNTH RECOVERY INSPECT — ${data.generatedAt}`);
  console.log(`owner ${data.owner} · program ${data.programId} · cluster ${data.cluster}`);
  console.log('');
  console.log(`wsXMR balance            ${fmt(data.wsxmrBalanceRaw, 8)} wsXMR`);
  if (data.pendingReturns) {
    const pr = data.pendingReturns;
    console.log(`pending returns          ${fmt(pr.collateralAmount, 9)} WSOL + ${fmt(pr.solAmount, 9)} SOL`);
    for (const a of pr.actions) console.log(`  action: ${a}`);
  } else {
    console.log('pending returns          (no account — nothing owed)');
  }
  console.log('');
  console.log(`mint requests            ${data.mints.length}`);
  for (const m of data.mints) {
    console.log(`  ${m.pda}  ${m.status}${m.expired ? ' (EXPIRED)' : ''}  ${fmt(m.wsxmrAmount, 8)} wsXMR  timeout ${m.timeoutIso}`);
    for (const a of m.actions) console.log(`    action: ${a}`);
  }
  console.log(`burn requests            ${data.burns.length}`);
  for (const b of data.burns) {
    console.log(`  ${b.pda}  ${b.status}${b.expired ? ' (EXPIRED)' : ''}${b.abandoned ? ' (abandoned)' : ''}  ${fmt(b.wsxmrAmount, 8)} wsXMR  deadline ${b.deadlineIso}`);
    for (const a of b.actions) console.log(`    action: ${a}`);
  }
  console.log(`co-LP requests           ${data.colpRequests.length}`);
  console.log(`co-LP positions (active) ${data.colpPositions.length}`);
  for (const p of data.colpPositions) {
    console.log(`  ${p.pda}  vault ${p.vault}  ${fmt(p.collateralOriginal, 9)} WSOL + ${fmt(p.wsxmrOriginal, 8)} wsXMR original`);
    for (const a of p.actions) console.log(`    action: ${a}`);
  }
  process.exit(0);
}

if (cmd === 'withdraw') {
  if (!keypair) { console.error('withdraw requires a keypair JSON path'); process.exit(64); }
  const prPda = c.pendingReturns(owner);
  const prAcc = await c.program.account.pendingReturns.fetch(prPda).catch(() => null);
  if (!prAcc) { console.log('no pending returns account — nothing to withdraw'); process.exit(0); }
  const hasSol = bi(prAcc.solAmount) > 0n;
  const hasCol = bi(prAcc.collateralAmount) > 0n;
  if (!hasSol && !hasCol) { console.log('pending returns account is empty'); process.exit(0); }

  if (hasSol) {
    const sig = await c.rpcIx(
      c.program.methods.withdrawSolReturns().accounts({
        owner, pendingReturns: prPda, globalState: c.globalState,
        solEscrow: c.solEscrow(), systemProgram: SystemProgram.programId,
      }), []);
    console.log(`withdrew SOL returns: ${sig}`);
  }
  if (hasCol) {
    const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
    const ownerCollateralAta = getAssociatedTokenAddressSync(c.collateralMint, owner, true, TOKEN_PROGRAM_ID);
    const pre = [wsol.ensureCollateralAtaInstruction(owner, owner, c.collateralMint)];
    const post = wsol.unwrapSolInstructions(owner, c.collateralMint);
    const sig = await c.rpcIx(
      c.program.methods.withdrawCollateralReturns().accounts({
        owner, pendingReturns: prPda, globalState: c.globalState,
        collateralMint: c.collateralMint,
        collateralEscrow: c.programCollateralVault,
        ownerCollateralAta,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).preInstructions(pre).postInstructions(post), []);
    console.log(`withdrew collateral returns: ${sig}`);
  }
  process.exit(0);
}

if (cmd === 'settle') {
  if (!keypair) { console.error('settle requires a keypair JSON path'); process.exit(64); }

  function parseHexSecret(value) {
    if (Array.isArray(value)) value = Buffer.from(value).toString('hex');
    if (typeof value !== 'string') return null;
    const clean = value.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{64}$/.test(clean)) return null;
    return Buffer.from(clean, 'hex');
  }

  function readBurnSecrets(file) {
    if (!file) return { byRequest: new Map(), fallback: null };
    let parsed;
    const text = fs.readFileSync(file, 'utf8').trim();
    const direct = parseHexSecret(text);
    if (direct) return { byRequest: new Map(), fallback: direct };
    try { parsed = JSON.parse(text); } catch {
      throw new Error('burn secret file must be raw 64-char hex or recovery JSON');
    }
    const entries = [];
    const pushEntry = (entry) => { if (entry && typeof entry === 'object') entries.push(entry); };
    if (Array.isArray(parsed)) parsed.forEach(pushEntry);
    else if (Array.isArray(parsed.requests)) parsed.requests.forEach(pushEntry);
    else pushEntry(parsed);
    const byRequest = new Map();
    let fallback = null;
    for (const entry of entries) {
      const secret = parseHexSecret(
        entry.userSecretHexLittleEndian ?? entry.userSecretHex ?? entry.secretHex ?? entry.secret ?? entry.userSecret,
      );
      if (!secret) continue;
      fallback ||= secret;
      for (const key of [entry.requestId, entry.requestIdHex, entry.pda, entry.burnRequestPda]) {
        if (typeof key === 'string' && key) byRequest.set(key.replace(/^0x/i, '').toLowerCase(), secret);
      }
    }
    if (!byRequest.size && !fallback) {
      throw new Error('no usable burn secret found; encrypted frontend exports must be decrypted first');
    }
    return { byRequest, fallback: entries.length === 1 ? fallback : null };
  }

  const secretsFile = readBurnSecrets(burnSecretPath);
  const secretForBurn = (pda, account) => secretsFile.byRequest.get(pda.toBase58().toLowerCase())
    || secretsFile.byRequest.get(hex(account.requestId).toLowerCase())
    || secretsFile.fallback;

  const now = Math.floor(Date.now() / 1000);
  const [mintRows, burnRows, vaultRows] = await Promise.all([
    c.program.account.mintRequest.all(),
    c.program.account.burnRequest.all(),
    c.program.account.vault.all(),
  ]);
  const mine = (key) => key?.toBase58?.() === owner.toBase58();
  const vaultByPda = new Map(vaultRows.map((r) => [r.publicKey.toBase58(), r.account]));
  const mints = mintRows.filter((r) => mine(r.account.initiator) || mine(r.account.recipient));
  const burns = burnRows.filter((r) => mine(r.account.user));
  const vaultCollateralEscrow = (vault) => c.vaultCollateralEscrow(vault);
  const mintAccounts = (a, pda) => {
    const vaultAcc = vaultByPda.get(a.lpVault.toBase58());
    if (!vaultAcc) throw new Error(`vault account missing for mint ${pda.toBase58()}`);
    return {
      caller: owner,
      vault: a.lpVault,
      globalState: c.globalState,
      marketPool: c.marketPool,
      mintRequest: pda,
      initiatorReturns: c.pendingReturns(a.initiator),
      wsxmrMint: c.wsxmrMint,
      recipientWsxmrAta: ataToken2022(c.wsxmrMint, a.recipient),
      lpWsxmrAta: ataToken2022(c.wsxmrMint, vaultAcc.lpAddress),
      pendingReturns: c.pendingReturns(a.initiator),
      collateralMint: c.collateralMint,
      vaultCollateralEscrow: vaultCollateralEscrow(a.lpVault),
      collateralEscrow: c.programCollateralVault,
      collateralTokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
  };
  const burnBaseAccounts = (a, pda) => ({
    caller: owner,
    user: owner,
    vault: a.lpVault,
    globalState: c.globalState,
    burnRequest: pda,
    wsxmrMint: c.wsxmrMint,
    userWsxmrAta: ataToken2022(c.wsxmrMint, owner),
    userPendingReturns: c.pendingReturns(owner),
    marketPool: c.marketPool,
    collateralMint: c.collateralMint,
    vaultCollateralEscrow: vaultCollateralEscrow(a.lpVault),
    collateralEscrow: c.programCollateralVault,
    collateralTokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram: TOKEN_2022_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  });

  const planned = [];
  const plan = (kind, label, send) => planned.push({ kind, label, send });

  for (const row of mints) {
    const a = row.account;
    const status = statusName(a.status);
    const timeout = Number(a.timeout?.toString?.() ?? 0);
    const refundOpen = timeout > 0 && now >= timeout + SECRET_RACE_GRACE_SECONDS;
    const accs = mintAccounts(a, row.publicKey);
    const label = `mint ${row.publicKey.toBase58()} (${status})`;
    if (['pending', 'keyProvided'].includes(status) && timeout > 0 && now >= timeout) {
      plan('mint', `${label}: cancelMint`, () => c.rpcIx(c.program.methods.cancelMint().accounts(accs), []));
    } else if (status === 'ready' && refundOpen) {
      plan('mint', `${label}: cancelMint`, () => c.rpcIx(c.program.methods.cancelMint().accounts(accs), []));
    } else if (status === 'secretRevealed') {
      const pre = [
        ensureToken2022AtaIx(owner, c.wsxmrMint, a.recipient),
        ensureToken2022AtaIx(owner, c.wsxmrMint, vaultByPda.get(a.lpVault.toBase58()).lpAddress),
      ];
      plan('mint', `${label}: finalizeMint`, () => c.rpcIx(c.program.methods.finalizeMint().accounts(accs).preInstructions(pre), []));
    } else if (status === 'keyCancelled' && refundOpen) {
      plan('mint', `${label}: reclaimParkedDeposit`, () => c.rpcIx(c.program.methods.reclaimParkedDeposit().accounts(accs), []));
    } else if (status === 'expiredReady' && refundOpen) {
      plan('mint', `${label}: sweepUnclaimedExpiredMint`, () => c.rpcIx(c.program.methods.sweepUnclaimedExpiredMint().accounts(accs), []));
    }
  }

  for (const row of burns) {
    const a = row.account;
    const status = statusName(a.status);
    const deadline = Number(a.deadline?.toString?.() ?? 0);
    const expired = deadline > 0 && now >= deadline;
    const slashClaim = bi(a.auctionSlashClaim ?? a.auction_slash_claim ?? 0);
    const accs = burnBaseAccounts(a, row.publicKey);
    const label = `burn ${row.publicKey.toBase58()} (${status})`;
    const secret = () => secretForBurn(row.publicKey, a);
    const requireSecret = () => {
      const value = secret();
      if (!value) throw new Error(`${label}: missing burn secret — pass --burn-secret-file`);
      return Array.from(value);
    };
    if (status === 'requested' && expired) {
      if (TAKE_COLLATERAL) {
        plan('burn', `${label}: forceSettleBurn (par collateral)`, () => c.rpcIx(c.program.methods.forceSettleBurn().accounts(accs), []));
      } else {
        const pre = [ensureToken2022AtaIx(owner, c.wsxmrMint, owner)];
        plan('burn', `${label}: abortBurn (wsXMR refund)`, () => c.rpcIx(c.program.methods.abortBurn().accounts(accs).preInstructions(pre), []));
      }
    } else if (status === 'proposed' && expired) {
      if (TAKE_COLLATERAL) {
        plan('burn', `${label}: settleDeclinedAtMarket (pool-price collateral)`, () => c.rpcIx(
          c.program.methods.settleDeclinedAtMarket(requireSecret()).accounts(accs), [],
        ));
      } else {
        const pre = [ensureToken2022AtaIx(owner, c.wsxmrMint, owner)];
        plan('burn', `${label}: resolveDeclinedProposal (wsXMR refund)`, () => c.rpcIx(
          c.program.methods.resolveDeclinedProposal(requireSecret()).accounts(accs).preInstructions(pre), [],
        ));
      }
    } else if (status === 'cancelled' && a.abandoned && expired && now < deadline + 30 * 86400) {
      const pre = [ensureToken2022AtaIx(owner, c.wsxmrMint, owner)];
      plan('burn', `${label}: resolveDeclinedProposal (abandoned-burn wsXMR refund)`, () => c.rpcIx(
        c.program.methods.resolveDeclinedProposal(requireSecret()).accounts(accs).preInstructions(pre), [],
      ));
    } else if ((status === 'committed' && expired && now >= deadline + BURN_FINALIZE_GRACE_SECONDS)
        || (status === 'slashed' && slashClaim > 0n)) {
      const vaultAcc = vaultByPda.get(a.lpVault.toBase58());
      if (!vaultAcc) throw new Error(`vault account missing for burn ${row.publicKey.toBase58()}`);
      plan('burn', `${label}: claimSlashedCollateral (par collateral)`, () => c.rpcIx(
        c.program.methods.claimSlashedCollateral(requireSecret()).accounts({
          ...accs,
          vaultLp: vaultAcc.lpAddress,
        }), [],
      ));
    }
  }

  if (!planned.length) {
    console.log('no due mint or burn exits for this owner');
    process.exit(0);
  }
  console.log(`settling ${planned.length} due exit(s) for ${owner.toBase58()}:`);
  for (const item of planned) console.log(`  - ${item.label}`);
  let failures = 0;
  for (const item of planned) {
    try {
      const sig = await item.send();
      console.log(`OK   ${item.label}: ${sig}`);
    } catch (e) {
      failures += 1;
      console.error(`FAIL ${item.label}: ${e.message}`);
    }
  }
  process.exit(failures ? 1 : 0);
}
