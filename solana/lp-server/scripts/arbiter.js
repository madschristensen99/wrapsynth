// arbiter.js — pool-vs-external arbitrage defender. THE ORACLE'S SECURITY MODEL.
//
// The endogenous oracle is manipulation-proof only if arbitrage capital trades
// the pool back toward the external XMR price — without it, holding a deviation
// costs the attacker nothing (see docs/SOLANA_CDP_INVARIANTS.md §V). This bot is
// that arbitrageur: it monitors the pool spot vs an external XMR/USD reference
// and swaps deviations away, profiting while imposing hold-cost on any attacker.
//
// The external price NEVER touches the chain — it only guides this bot's
// off-chain trading decisions. Trust model intact: worst case a bad feed makes
// the bot trade suboptimally with its own inventory.
//
//   node scripts/arbiter.js             # single pass (dry-run unless --act)
//   node scripts/arbiter.js --loop 30   # every 30s
//   node scripts/arbiter.js --act       # actually swap
//
// Env: LP_KEYPAIR (inventory owner), TRIGGER_BPS (default 150), TARGET_BPS
// (default 70 — restore deviation inside this band), MAX_DEPTH_FRAC (default
// 0.25 — never move more than this fraction of a reserve per swap).

import { getAssociatedTokenAddressSync, getAccount, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { ComputeBudgetProgram } from '@solana/web3.js';
import BN from 'bn.js';
import { WrapSynthClient } from '../../client/client.js';

const TRIGGER_BPS = Number(process.env.TRIGGER_BPS || 150);
const TARGET_BPS = Number(process.env.TARGET_BPS || 70);
const MAX_DEPTH_FRAC = Number(process.env.MAX_DEPTH_FRAC || 0.25);
const ACT = process.argv.includes('--act');
const LOOP_S = process.argv.includes('--loop')
  ? Number(process.argv[process.argv.indexOf('--loop') + 1] || 30)
  : null;

const c = WrapSynthClient.fromDevnet(process.env.LP_KEYPAIR || process.env.HOME + '/.config/solana/id.json');
const me = c.payer;
const collAta = getAssociatedTokenAddressSync(c.collateralMint, me.publicKey, true, TOKEN_PROGRAM_ID);
const wsxmrAta = getAssociatedTokenAddressSync(c.wsxmrMint, me.publicKey, true, TOKEN_2022_PROGRAM_ID);

async function xmrUsdPrice() {
  // Kraken first, CoinGecko fallback. Both public, no key.
  try {
    const r = await fetch('https://api.kraken.com/0/public/Ticker?pair=XMRUSD');
    const j = await r.json();
    const k = Object.keys(j.result || {})[0];
    if (k) return Number(j.result[k].c[0]);
  } catch {}
  const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd');
  const j = await r.json();
  return Number(j.monero.usd);
}

/** exact-in xyk quote with 0.3% fee (mirrors program swap_quote) */
function quote(ain, rin, rout) {
  const eff = (BigInt(ain) * 997n) / 1000n;
  return (eff * BigInt(rout)) / (BigInt(rin) + eff);
}

async function pass() {
  const pool = await c.fetchRetry(() => c.program.account.marketPool.fetch(c.marketPool));
  const C = BigInt(pool.collateralReserve.toString());
  const W = BigInt(pool.wsxmrReserve.toString());
  if (C === 0n || W === 0n) return console.log('pool empty — nothing to arbitrate');
  // spot: collateral base units (6dec) per 1 wsXMR; wsxmr is 8dec.
  // price in USD per wsXMR = (C/1e6) / (W/1e8)
  const spotUsd = (Number(C) / 1e6) / (Number(W) / 1e8);
  const ref = await xmrUsdPrice();
  const ratio = spotUsd / ref;
  const devBps = Math.round((ratio - 1) * 10000);
  console.log(`spot $${spotUsd.toFixed(2)} | ref $${ref.toFixed(2)} | deviation ${devBps}bps`);

  if (Math.abs(devBps) < TRIGGER_BPS) return console.log('within band — no action');

  // Target: restore to TARGET_BPS deviation (leave noise band, avoid overtrading).
  const targetRatio = 1 + Math.sign(devBps) * TARGET_BPS / 10000;
  const k = targetRatio / ratio; // price multiplier we want to achieve (<1 sell-wsxmr, >1 buy)
  const poolHigh = devBps > 0; // wsxmr expensive in pool → sell wsxmr to pool

  // xyk inverse: input to move price by factor k. price ∝ (reserveCollat/reserveW).
  // Selling wsxmr (poolHigh): eff_in_W = W*(1/sqrt(k) - 1)... derive:
  // P ∝ C/W. After adding win wsxmr and removing collateral, P1/P0 = k.
  // Using invariant: W' = W/sqrt(k), so eff_in = W*(1/sqrt(k) - 1).
  // Buying wsxmr (!poolHigh): C' = C*sqrt(k)... symmetric: eff_in = C*(sqrt(k) - 1).
  let collateralIn, amountIn;
  if (poolHigh) {
    const effIn = Number(W) * (1 / Math.sqrt(k) - 1);
    amountIn = BigInt(Math.floor(effIn / 0.997));
    collateralIn = false;
  } else {
    const effIn = Number(C) * (Math.sqrt(k) - 1);
    amountIn = BigInt(Math.floor(effIn / 0.997));
    collateralIn = true;
  }
  // Cap at MAX_DEPTH_FRAC of input reserve.
  const cap = BigInt(Math.floor(Number(poolHigh ? W : C) * MAX_DEPTH_FRAC));
  if (amountIn > cap) amountIn = cap;
  if (amountIn <= 0n) return console.log('nothing sizable to trade');

  const [rin, rout] = poolHigh ? [W, C] : [C, W];
  const expectedOut = quote(amountIn, rin, rout);
  const minOut = (expectedOut * 995n) / 1000n; // 0.5% tolerance
  const side = poolHigh ? 'sell wsxmr→collateral' : 'buy wsxmr with collateral';
  console.log(`${ACT ? 'EXEC' : 'DRY'} ${side}: in ${amountIn} expect ${expectedOut} min ${minOut}`);

  // inventory check
  const ata = poolHigh ? wsxmrAta : collAta;
  const tp = poolHigh ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const bal = (await getAccount(c.conn, ata, undefined, tp)).amount;
  if (BigInt(bal.toString()) < amountIn) {
    return console.log(`insufficient inventory: have ${bal} need ${amountIn} — rebalance needed`);
  }
  if (!ACT) return;

  const tx = await c.program.methods.swap(collateralIn, new BN(amountIn.toString()), new BN(minOut.toString()))
    .accounts({
      user: me.publicKey, globalState: c.globalState, marketPool: c.marketPool,
      collateralMint: c.collateralMint, wsxmrMint: c.wsxmrMint,
      marketCollateralVault: c.marketCollateralVault, marketWsxmrVault: c.marketWsxmrVault,
      userCollateralAta: collAta, userWsxmrAta: wsxmrAta,
      collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
    }).transaction();
  tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
  const sig = await c.rpcIx(await c.program.methods.swap(collateralIn, new BN(amountIn.toString()), new BN(minOut.toString()))
    .accounts({
      user: me.publicKey, globalState: c.globalState, marketPool: c.marketPool,
      collateralMint: c.collateralMint, wsxmrMint: c.wsxmrMint,
      marketCollateralVault: c.marketCollateralVault, marketWsxmrVault: c.marketWsxmrVault,
      userCollateralAta: collAta, userWsxmrAta: wsxmrAta,
      collateralTokenProgram: TOKEN_PROGRAM_ID, tokenProgram: TOKEN_2022_PROGRAM_ID,
    }), []);
  console.log('swap executed:', sig);
}

(async () => {
  for (;;) {
    try { await pass(); } catch (e) { console.error('[arbiter err]', (e.message || '').slice(0, 200)); }
    if (!LOOP_S) break;
    await new Promise((r) => setTimeout(r, LOOP_S * 1000));
  }
})();
