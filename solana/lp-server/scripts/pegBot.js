// pegBot.js — Solana endogenous-market arbitrage keeper.
//
// The endogenous oracle is only safe if economically rational capital keeps the
// program-owned wsXMR/collateral pool close to external XMR liquidity. This bot
// is that operational security component: it reads an external XMR/USD reference,
// compares it with pool spot, and exact-in swaps toward the reference.
//
// Default is DRY RUN. Set PEG_DRY_RUN=0 only after funding the keeper wallet
// with both pool assets and reviewing the sizing parameters.
//
//   node scripts/pegBot.js                 # dry-run loop
//   PEG_DRY_RUN=0 node scripts/pegBot.js   # live trading
//
// Env:
//   PEG_BOT_KEYPAIR / LP_KEYPAIR     keeper keypair (default ~/.config/solana/id.json)
//   PEG_INTERVAL_MS                  default 15000
//   PEG_DRIFT_BPS                    default 30
//   PEG_MAX_TRADE_PCT                default 25 (% of relevant wallet balance)
//   PEG_SLIPPAGE_BPS                 default 25
//   PEG_MIN_SOL                      default 0.01
//   PEG_REFERENCE_XMR_USD            optional fixed reference for tests/devnet
//   PEG_COLLATERAL_USD               optional fixed collateral USD price (auto-fetched for WSOL, 1 for stablecoins)
//   PEG_DRY_RUN                      default 1; set 0 to send swaps

import {
  getAccount,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import { ComputeBudgetProgram } from '@solana/web3.js';
import BN from 'bn.js';
import { WrapSynthClient, wsol } from '../../client/client.js';

const INTERVAL_MS = Number(process.env.PEG_INTERVAL_MS || 15_000);
const DRIFT_BPS = BigInt(process.env.PEG_DRIFT_BPS || 30);
const MAX_TRADE_PCT = BigInt(process.env.PEG_MAX_TRADE_PCT || 25);
const SLIPPAGE_BPS = BigInt(process.env.PEG_SLIPPAGE_BPS || 25);
const MIN_SOL = BigInt(Math.floor(Number(process.env.PEG_MIN_SOL || 0.01) * 1e9));
const DRY_RUN = process.env.PEG_DRY_RUN !== '0';
const HEARTBEAT_TICKS = 8;
const WSXMR_UNIT = 100_000_000n;
const BPS = 10_000n;

const keypairPath = process.env.PEG_BOT_KEYPAIR
  || process.env.LP_KEYPAIR
  || `${process.env.HOME}/.config/solana/id.json`;
const c = WrapSynthClient.fromDevnet(keypairPath);
const keeper = c.payer;

function quoteExactIn(amountIn, reserveIn, reserveOut) {
  amountIn = BigInt(amountIn);
  reserveIn = BigInt(reserveIn);
  reserveOut = BigInt(reserveOut);
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  // Match the on-chain integer math exactly. The effective input is floored
  // before the curve division; using the continuous Uniswap-style scaled
  // denominator overestimates output for small devnet trades and caused every
  // keeper swap to revert on SlippageExceeded.
  const effectiveIn = amountIn * 997n / 1000n;
  if (effectiveIn <= 0n) return 0n;
  return (effectiveIn * reserveOut) / (reserveIn + effectiveIn);
}

function spotPrice(collateralReserve, wsxmrReserve) {
  collateralReserve = BigInt(collateralReserve);
  wsxmrReserve = BigInt(wsxmrReserve);
  if (wsxmrReserve === 0n) return 0n;
  return collateralReserve * WSXMR_UNIT / wsxmrReserve;
}

function priceAfter(collateralIn, amountIn, collateralReserve, wsxmrReserve) {
  const c0 = BigInt(collateralReserve);
  const w0 = BigInt(wsxmrReserve);
  if (collateralIn) {
    const out = quoteExactIn(amountIn, c0, w0);
    return spotPrice(c0 + BigInt(amountIn), w0 - out);
  }
  const out = quoteExactIn(amountIn, w0, c0);
  return spotPrice(c0 - out, w0 + BigInt(amountIn));
}

/** Largest input that moves toward but not past target; maxIn if target is unreachable. */
export function inputTowardTarget(collateralIn, maxIn, collateralReserve, wsxmrReserve, targetPrice) {
  maxIn = BigInt(maxIn);
  targetPrice = BigInt(targetPrice);
  if (maxIn <= 0n) return 0n;
  const crosses = (x) => {
    const p = priceAfter(collateralIn, x, collateralReserve, wsxmrReserve);
    return collateralIn ? p >= targetPrice : p <= targetPrice;
  };
  if (!crosses(maxIn)) return maxIn;
  let lo = 0n, hi = maxIn;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (crosses(mid)) hi = mid - 1n; else lo = mid;
  }
  return lo;
}

async function krakenXmrPrice() {
  const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=XMRUSD', {
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  const k = Object.keys(j.result || {})[0];
  const price = k ? Number(j.result[k].c[0]) : 0;
  if (!price) throw new Error('no Kraken XMR-USD price');
  return price;
}

async function yahooXmrPrice() {
  const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/XMR-USD?interval=1d&range=1d', {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  const price = (await res.json())?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (!price) throw new Error('no Yahoo XMR-USD price');
  return Number(price);
}

async function coingeckoXmrPrice() {
  const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd', {
    signal: AbortSignal.timeout(8000),
  });
  const price = (await res.json())?.monero?.usd;
  if (!price) throw new Error('no CoinGecko monero price');
  return Number(price);
}

let referenceCache = null;
let referenceAt = 0;
async function referenceXmrUsd() {
  if (process.env.PEG_REFERENCE_XMR_USD) return { price: Number(process.env.PEG_REFERENCE_XMR_USD), src: 'env' };
  if (referenceCache && Date.now() - referenceAt < 45_000) return referenceCache;
  for (const [src, fn] of [['kraken', krakenXmrPrice], ['yahoo', yahooXmrPrice], ['coingecko', coingeckoXmrPrice]]) {
    try {
      const price = await fn();
      if (price > 0) {
        referenceCache = { price, src };
        referenceAt = Date.now();
        return referenceCache;
      }
    } catch {}
  }
  return null;
}

async function krakenSolPrice() {
  const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=SOLUSD', {
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  const k = Object.keys(j.result || {})[0];
  const price = k ? Number(j.result[k].c[0]) : 0;
  if (!price) throw new Error('no Kraken SOL-USD price');
  return price;
}

async function yahooSolPrice() {
  const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/SOL-USD?interval=1d&range=1d', {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  const price = (await res.json())?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (!price) throw new Error('no Yahoo SOL-USD price');
  return Number(price);
}

async function coingeckoSolPrice() {
  const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', {
    signal: AbortSignal.timeout(8000),
  });
  const price = (await res.json())?.solana?.usd;
  if (!price) throw new Error('no CoinGecko solana price');
  return Number(price);
}

let solRefCache = null;
let solRefAt = 0;
async function referenceCollateralUsd() {
  if (process.env.PEG_COLLATERAL_USD) return { price: Number(process.env.PEG_COLLATERAL_USD), src: 'env' };
  if (!c.isNativeWsol) return { price: 1, src: 'fixed-1' };
  if (solRefCache && Date.now() - solRefAt < 45_000) return solRefCache;
  for (const [src, fn] of [['kraken', krakenSolPrice], ['yahoo', yahooSolPrice], ['coingecko', coingeckoSolPrice]]) {
    try {
      const price = await fn();
      if (price > 0) {
        solRefCache = { price, src };
        solRefAt = Date.now();
        return solRefCache;
      }
    } catch {}
  }
  return null;
}

async function tokenBalance(ata, tokenProgram) {
  try {
    return BigInt((await getAccount(c.conn, ata, undefined, tokenProgram)).amount.toString());
  } catch {
    return 0n;
  }
}

let busy = false;
let ticks = 0;
async function tick() {
  if (busy) return;
  busy = true;
  ticks++;
  try {
    const ref = await referenceXmrUsd();
    if (!ref || !(ref.price > 0)) {
      console.log('[peg-sol] no XMR reference price — skipping');
      return;
    }
    const pool = await c.fetchRetry(() => c.program.account.marketPool.fetch(c.marketPool));
    const collateralReserve = BigInt(pool.collateralReserve.toString());
    const wsxmrReserve = BigInt(pool.wsxmrReserve.toString());
    if (collateralReserve === 0n || wsxmrReserve === 0n) {
      console.log('[peg-sol] empty/one-sided pool — skipping');
      return;
    }

    const collRef = await referenceCollateralUsd();
    if (!collRef || !(collRef.price > 0)) {
      console.log('[peg-sol] no collateral reference price — skipping');
      return;
    }
    const collateralScale = 10 ** c.collateralDecimals;
    const target = BigInt(Math.round((ref.price / collRef.price) * collateralScale));
    const spot = spotPrice(collateralReserve, wsxmrReserve);
    const diff = spot > target ? spot - target : target - spot;
    const drift = diff * BPS / target;
    if (drift < DRIFT_BPS) {
      if (ticks === 1 || ticks % HEARTBEAT_TICKS === 0) {
        console.log(`[peg-sol] ok — drift ${drift}bps (<${DRIFT_BPS}) | XMR $${ref.price.toFixed(2)} (${ref.src}) | coll $${collRef.price.toFixed(2)} (${collRef.src}) | spot ${spot} target ${target}`);
      }
      return;
    }

    const sol = BigInt(await c.conn.getBalance(keeper.publicKey));
    if (sol < MIN_SOL) {
      console.log('[peg-sol] LOW SOL — skipping');
      return;
    }

    // Pool spot below reference means wsXMR is cheap: buy wsXMR with collateral.
    const collateralIn = spot < target;
    const collateralAta = getAssociatedTokenAddressSync(c.collateralMint, keeper.publicKey, true, TOKEN_PROGRAM_ID);
    const wsxmrAta = getAssociatedTokenAddressSync(c.wsxmrMint, keeper.publicKey, true, TOKEN_2022_PROGRAM_ID);
    const existingWsol = await tokenBalance(collateralAta, TOKEN_PROGRAM_ID);
    const spendableNativeSol = c.isNativeWsol && sol > MIN_SOL ? sol - MIN_SOL : 0n;
    const balance = collateralIn
      ? (c.isNativeWsol ? existingWsol + spendableNativeSol : existingWsol)
      : await tokenBalance(wsxmrAta, TOKEN_2022_PROGRAM_ID);
    const maxIn = balance * MAX_TRADE_PCT / 100n;
    const amountIn = inputTowardTarget(collateralIn, maxIn, collateralReserve, wsxmrReserve, target);
    const symbol = collateralIn ? (c.isNativeWsol ? 'SOL' : 'collateral') : 'wsXMR';
    if (amountIn <= 0n) {
      console.log(`[peg-sol] drift ${drift}bps but no usable ${symbol} balance — skipping`);
      return;
    }

    const expectedOut = collateralIn
      ? quoteExactIn(amountIn, collateralReserve, wsxmrReserve)
      : quoteExactIn(amountIn, wsxmrReserve, collateralReserve);
    if (expectedOut <= 0n) {
      console.log(`[peg-sol] drift ${drift}bps but ${symbol} inventory dust amountIn=${amountIn} yields zero output — skipping`);
      return;
    }
    const minOut = expectedOut * (BPS - SLIPPAGE_BPS) / BPS;
    console.log(`[peg-sol] drift ${drift}bps | XMR $${ref.price.toFixed(2)} (${ref.src}) | ${collateralIn ? `buy wsXMR with ${symbol}` : 'sell wsXMR'} amountIn=${amountIn} minOut=${minOut} spot=${spot} target=${target}${DRY_RUN ? ' | DRY RUN' : ''}`);
    if (DRY_RUN) return;

    const pre = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 })];
    const post = [];
    if (c.isNativeWsol) {
      if (collateralIn) {
        pre.push(...wsol.wrapSolInstructions(keeper.publicKey, amountIn, c.collateralMint, existingWsol));
      } else {
        pre.push(wsol.ensureCollateralAtaInstruction(keeper.publicKey, keeper.publicKey, c.collateralMint));
        post.push(...wsol.unwrapSolInstructions(keeper.publicKey, c.collateralMint));
      }
    }

    const sig = await c.rpcIx(
      c.program.methods.swap(collateralIn, new BN(amountIn.toString()), new BN(minOut.toString())).accounts({
        user: keeper.publicKey,
        globalState: c.globalState,
        marketPool: c.marketPool,
        collateralMint: c.collateralMint,
        wsxmrMint: c.wsxmrMint,
        marketCollateralVault: c.marketCollateralVault,
        marketWsxmrVault: c.marketWsxmrVault,
        userCollateralAta: collateralAta,
        userWsxmrAta: wsxmrAta,
        collateralTokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      }).preInstructions(pre).postInstructions(post),
      []
    );
    console.log(`[peg-sol] swap sent: ${sig}`);

    // Inventory depletion alert — an arb defender with a one-sided wallet
    // cannot defend the peg in both directions. Warn loudly when either side
    // falls below PEG_MIN_INVENTORY_PCT of the pool's matching reserve.
    const minPct = BigInt(process.env.PEG_MIN_INVENTORY_PCT || 20);
    const postWsol = await tokenBalance(collateralAta, TOKEN_PROGRAM_ID);
    const postNative = c.isNativeWsol ? BigInt(await c.conn.getBalance(keeper.publicKey)) : 0n;
    const collBal = c.isNativeWsol ? postWsol + (postNative > MIN_SOL ? postNative - MIN_SOL : 0n) : postWsol;
    const wxBal = await tokenBalance(wsxmrAta, TOKEN_2022_PROGRAM_ID);
    if (collateralReserve > 0n && collBal * 100n < collateralReserve * minPct) {
      console.log(`[peg-sol] WARNING: collateral inventory ${collBal} < ${minPct}% of pool reserve ${collateralReserve} — cannot defend a low-wsXMR-price manipulation`);
    }
    if (wsxmrReserve > 0n && wxBal * 100n < wsxmrReserve * minPct) {
      console.log(`[peg-sol] WARNING: wsXMR inventory ${wxBal} < ${minPct}% of pool reserve ${wsxmrReserve} — cannot defend a high-wsXMR-price manipulation`);
    }
  } catch (e) {
    console.log('[peg-sol] error:', (e?.message || String(e)).slice(0, 220));
  } finally {
    busy = false;
  }
}

async function main() {
  console.log(`[peg-sol] keeper ${keeper.publicKey.toBase58()} | pool ${c.marketPool.toBase58()} | drift>${DRIFT_BPS}bps every ${INTERVAL_MS / 1000}s${DRY_RUN ? ' | DRY RUN' : ' | LIVE'}`);
  await tick();
  setInterval(tick, INTERVAL_MS);
}

if (process.env.PEG_BOT_TEST_MODE !== '1') {
  main();
}
