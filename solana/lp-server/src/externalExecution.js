import fs from 'node:fs';
import path from 'node:path';
import bs58 from 'bs58';
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createTransferCheckedInstruction } from '@solana/spl-token';
import { ceilDiv, quote, swapIx } from './raydiumCpmm.js';

const UNIT = 100_000_000n;
const BPS = 10_000n;
const margin = (amount, bps) => ceilDiv(amount * (BPS + bps), BPS);

export function externalPolicy(live, env = process.env) {
  const policy = {
    live, journal: env.RAYDIUM_JOURNAL,
    cap: BigInt(env.RAYDIUM_MAX_TRADE_LAMPORTS || (live ? 0 : 100_000_000)),
    daily: BigInt(env.RAYDIUM_DAILY_LAMPORTS || 0),
    feeBudget: BigInt(env.RAYDIUM_FEE_LAMPORTS || 20_000),
    slippage: BigInt(env.RAYDIUM_SLIPPAGE_BPS || 25),
    impact: BigInt(env.RAYDIUM_MAX_IMPACT_BPS || 150),
    margin: BigInt(env.RAYDIUM_MARGIN_BPS || 10),
  };
  if (policy.cap <= 0n || policy.feeBudget < 5000n || policy.margin <= 0n ||
      policy.margin > BPS || policy.slippage < 0n || policy.slippage > 200n ||
      policy.impact <= 0n || policy.impact > 500n ||
      (live && (policy.daily < policy.cap || !path.isAbsolute(policy.journal || '')))) {
    throw new Error('Invalid Raydium risk limits, budget or journal');
  }
  if (live && (env.PEG_REFERENCE_XMR_USD || env.PEG_COLLATERAL_USD || env.BID_REF_PRICE_RAW ||
      env.BID_ALLOW_UNPROFITABLE === '1' || !(Number(env.REFERENCE_CACHE_MS || 45000) <= 45000) ||
      !(Number(env.REFERENCE_MAX_DIVERGENCE_BPS || 200) <= 200))) {
    throw new Error('Live Raydium execution requires bounded independent references');
  }
  return policy;
}

export function sourceBid(m, debt, payout, reference, profitBps, policy, bidIx) {
  if (reference <= 0n || profitBps <= 0n || debt <= m.ws.balance) throw new Error('Invalid bid inputs');
  const q = quote(m, true, true, debt - m.ws.balance, policy.slippage, policy.impact);
  const held = ceilDiv(m.ws.balance * reference, UNIT);
  const cost = held + q.maxIn + policy.feeBudget;
  const minimum = margin(cost, profitBps);
  if (q.maxIn > policy.cap || payout < minimum) throw new Error('External bid exceeds budget or margin');
  // SPL Token checks funds even for a transfer to self. Assert the minimum
  // ending WSOL balance atomically: a smaller payout or a zero-debt cure
  // between simulation and inclusion must roll back the swap as well.
  const floor = m.sol.balance + minimum - q.maxIn;
  const guard = createTransferCheckedInstruction(m.sol.ata, m.sol.mint, m.sol.ata, m.owner, floor, 9);
  return { q, notional: q.maxIn, instructions: [swapIx(m, q), bidIx, guard] };
}

export function pegTrade(m, reference, driftBps, tradePct, policy) {
  if (reference <= 0n || tradePct <= 0n || tradePct > 100n || driftBps <= 0n) throw new Error('Invalid peg inputs');
  const spot = m.sol.reserve * UNIT / m.ws.reserve;
  const buy = spot < reference;
  const drift = buy ? reference - spot : spot - reference;
  if (drift * BPS < reference * driftBps) return null;
  const input = buy ? m.sol : m.ws;
  // Conservative half-distance step, never more than 0.5% of the input reserve.
  const amount = [input.balance * tradePct / 100n, input.reserve / 200n,
    input.reserve * drift / (2n * (buy ? reference : spot)),
    buy ? policy.cap : policy.cap * UNIT / reference].reduce((a, b) => a < b ? a : b);
  if (!amount) throw new Error('Raydium keeper inventory depleted or trade below dust');
  const q = quote(m, buy, false, amount, policy.slippage, policy.impact);
  const notional = buy ? amount : ceilDiv(amount * reference, UNIT);
  const proceeds = buy ? q.minOut * reference / UNIT : q.minOut;
  if (proceeds < margin(notional + policy.feeBudget, policy.margin)) return null;
  return { q, notional, instructions: [swapIx(m, q)] };
}

// One journal per dedicated wallet. Reserve exposure before submission. An
// unknown signature remains blocking until finalized or manually reconciled.
export async function checkJournal(conn, policy, owner, notional, now = Date.now()) {
  if (notional <= 0n || notional > policy.cap) throw new Error('Raydium per-trade budget exceeded');
  const text = fs.readFileSync(policy.journal, 'utf8');
  if (text && !text.endsWith('\n')) throw new Error('Incomplete execution journal');
  const rows = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
  let total = notional;
  for (const row of rows) {
    if (row.owner !== owner || !Number.isSafeInteger(row.at) || row.at > now ||
        !row.signature || BigInt(row.notional) <= 0n) throw new Error('Invalid execution journal');
    if (now - row.at < 86_400_000) total += BigInt(row.notional);
  }
  if (total > policy.daily) throw new Error('Raydium rolling 24h budget exhausted');
  const last = rows.at(-1);
  if (!last) return;
  if (now - last.at < 60_000) throw new Error('Raydium cooldown');
  const { value } = await conn.getSignatureStatuses([last.signature], { searchTransactionHistory: true });
  if (value[0]?.confirmationStatus !== 'finalized' || value[0].err) {
    throw new Error(`Reconcile prior Raydium execution: ${last.signature}`);
  }
}

export async function executeExternal(c, m, plan, policy) {
  if (!policy.live) return execute(c, m, plan, policy);
  // Serialize the budget check through durable reservation, including across
  // overlapping polling passes. A crash leaves a lock for operator review.
  const lock = `${policy.journal}.lock`;
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    return await execute(c, m, plan, policy);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

async function execute(c, m, plan, policy) {
  const { q, instructions, notional } = plan;
  const owner = m.owner.toBase58();
  if (policy.live) await checkJournal(c.conn, policy, owner, notional);
  const opts = { commitment: 'confirmed', minContextSlot: m.slot };
  const latest = await c.conn.getLatestBlockhash(opts);
  const message = new TransactionMessage({
    payerKey: m.owner, recentBlockhash: latest.blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), ...instructions],
  }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  if (tx.serialize().length > 1232) throw new Error('Atomic transaction exceeds packet size');
  const { value: fee } = await c.conn.getFeeForMessage(message, 'confirmed');
  if (fee == null || BigInt(fee) > policy.feeBudget) throw new Error('Unknown or excessive transaction fee');
  const { value: sim } = await c.conn.simulateTransaction(tx, { ...opts, sigVerify: false });
  if (sim.err) throw new Error(`Atomic simulation failed: ${JSON.stringify(sim.err)}`);
  if (Date.now() - m.at > 10_000 || Date.now() < m.at) throw new Error('Expired Raydium quote');
  console.log(`[raydium] ${policy.live ? 'LIVE' : 'SIMULATED'} slot=${m.slot} maxIn=${q.maxIn} minOut=${q.minOut} fee=${fee}`);
  if (!policy.live) return;
  tx.sign([c.payer]);
  const signature = bs58.encode(tx.signatures[0]);
  const row = { at: Date.now(), owner, signature, pool: m.pool.toBase58(), notional: String(notional),
    input: q.input.mint.toBase58(), maxIn: String(q.maxIn), minOut: String(q.minOut), fee };
  const fd = fs.openSync(policy.journal, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(row)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  console.log(`[raydium] submitting ${signature}`);
  const sent = await c.conn.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed', minContextSlot: m.slot });
  if (sent !== signature) throw new Error(`RPC signature mismatch; reconcile ${signature}`);
  const result = await c.conn.confirmTransaction({ ...latest, signature }, 'confirmed');
  if (result.value.err) throw new Error(`Execution failed: ${signature}`);
  console.log(`[raydium] confirmed ${signature}`);
  return signature;
}
