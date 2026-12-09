// referencePrice.js — external XMR/SOL market reference with multi-source failover.
// Shared by the peg keeper and the kill switch so both react to the same
// external market price rather than the protocol's own pool (which is the price
// most likely to lag in a depeg — M1).
async function krakenPrice(pair) {
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pair}`, {
    signal: AbortSignal.timeout(8000),
  });
  const j = await res.json();
  const k = Object.keys(j.result || {})[0];
  const price = k ? Number(j.result[k].c[0]) : 0;
  if (!price) throw new Error(`no Kraken ${pair} price`);
  return price;
}

async function yahooPrice(symbol) {
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=1d`, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  const price = (await res.json())?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (!price) throw new Error(`no Yahoo ${symbol} price`);
  return Number(price);
}

async function coingeckoPrice(id) {
  const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, {
    signal: AbortSignal.timeout(8000),
  });
  const price = (await res.json())?.[id]?.usd;
  if (!price) throw new Error(`no CoinGecko ${id} price`);
  return Number(price);
}

const cache = new Map();
async function withFailover(key, envVar, sources) {
  if (process.env[envVar]) return { price: Number(process.env[envVar]), src: 'env' };
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 45_000) return hit.value;
  for (const [src, fn] of sources) {
    try {
      const price = await fn();
      if (price > 0) {
        const value = { price, src };
        cache.set(key, { value, at: Date.now() });
        return value;
      }
    } catch {}
  }
  return null;
}

export function referenceXmrUsd() {
  return withFailover('xmr', 'PEG_REFERENCE_XMR_USD', [
    ['kraken', () => krakenPrice('XMRUSD')],
    ['yahoo', () => yahooPrice('XMR-USD')],
    ['coingecko', () => coingeckoPrice('monero')],
  ]);
}

export function referenceSolUsd() {
  return withFailover('sol', 'PEG_COLLATERAL_USD', [
    ['kraken', () => krakenPrice('SOLUSD')],
    ['yahoo', () => yahooPrice('SOL-USD')],
    ['coingecko', () => coingeckoPrice('solana')],
  ]);
}

/// External XMR/SOL ratio (SOL per 1 XMR). Null when either leg is unavailable.
export async function referenceXmrSol() {
  const [xmr, sol] = await Promise.all([referenceXmrUsd(), referenceSolUsd()]);
  if (!xmr || !sol || !(xmr.price > 0) || !(sol.price > 0)) return null;
  return { ratio: xmr.price / sol.price, xmrUsd: xmr.price, solUsd: sol.price, src: `${xmr.src}/${sol.src}` };
}
