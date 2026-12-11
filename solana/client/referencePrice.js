// referencePrice.js — cross-checked external XMR/SOL market references.
// Shared by the peg keeper and kill switch. The previous failover API trusted
// whichever single source answered first; keeper actions now require agreement
// from at least two independent sources within a bounded divergence (M3).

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

const DIVERGENCE_BPS = Number(process.env.REFERENCE_MAX_DIVERGENCE_BPS || 200); // 2%
const CACHE_MS = Number(process.env.REFERENCE_CACHE_MS || 45_000);
const cache = new Map();

const ASSETS = {
  xmr: {
    envVar: 'PEG_REFERENCE_XMR_USD',
    min: 20,
    max: 5_000,
    sources: [
      ['kraken', () => krakenPrice('XMRUSD')],
      ['yahoo', () => yahooPrice('XMR-USD')],
      ['coingecko', () => coingeckoPrice('monero')],
    ],
  },
  sol: {
    envVar: 'PEG_COLLATERAL_USD',
    min: 1,
    max: 2_000,
    sources: [
      ['kraken', () => krakenPrice('SOLUSD')],
      ['yahoo', () => yahooPrice('SOL-USD')],
      ['coingecko', () => coingeckoPrice('solana')],
    ],
  },
};

function median(values) {
  const xs = [...values].sort((a, b) => a - b);
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function aggregateValid(asset, valid) {
  if (valid.length < 2) return null;
  const prices = valid.map((v) => v.price);
  const med = median(prices);
  if (!(med >= asset.min && med <= asset.max)) return null;
  const worstBps = Math.max(...prices.map((p) => Math.abs(p - med) / med * 10_000));
  const spreadBps = (Math.max(...prices) - Math.min(...prices)) / med * 10_000;
  // Pairwise spread is the important manipulation bound. With two sources this
  // is stricter than merely being within 2% of their average.
  if (worstBps > DIVERGENCE_BPS || spreadBps > DIVERGENCE_BPS) return null;
  return {
    price: med,
    src: `median(${valid.map((v) => v.src).join('+')})`,
    sources: valid,
    spreadBps,
  };
}

async function fetchAssetSources(asset) {
  const settled = await Promise.all(asset.sources.map(async ([src, fn]) => {
    try {
      const price = await fn();
      if (Number.isFinite(price) && price >= asset.min && price <= asset.max) return { src, price };
    } catch {}
    return null;
  }));
  return settled.filter(Boolean);
}

async function referenceAsset(assetKey) {
  const asset = ASSETS[assetKey];
  if (process.env[asset.envVar]) {
    // Explicit operator-fixed references are for tests/devnet rehearsal, not a
    // production failover. They remain intentionally trusted configuration.
    return { price: Number(process.env[asset.envVar]), src: 'env', sources: [{ src: 'env', price: Number(process.env[asset.envVar]) }], spreadBps: 0 };
  }
  const cacheKey = `asset:${assetKey}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = aggregateValid(asset, await fetchAssetSources(asset));
  if (value) cache.set(cacheKey, { value, at: Date.now() });
  return value;
}

export function referenceXmrUsd() {
  return referenceAsset('xmr');
}

export function referenceSolUsd() {
  return referenceAsset('sol');
}

/// External XMR/SOL ratio (SOL per 1 XMR), formed only when both legs have
/// cross-source agreement. Null fails closed when independent external prices
/// are unavailable or divergent; callers must not fall back to protocol spot.
export async function referenceXmrSol() {
  const xmrEnv = process.env.PEG_REFERENCE_XMR_USD;
  const solEnv = process.env.PEG_COLLATERAL_USD;
  if (xmrEnv && solEnv) {
    const xmrPrice = Number(xmrEnv);
    const solPrice = Number(solEnv);
    if (xmrPrice > 0 && solPrice > 0) {
      return { ratio: xmrPrice / solPrice, xmrUsd: xmrPrice, solUsd: solPrice, src: 'env/env', spreadBps: 0 };
    }
  }

  const hit = cache.get('ratio:xmr-sol');
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const [xmrValid, solValid] = await Promise.all([
    fetchAssetSources(ASSETS.xmr),
    fetchAssetSources(ASSETS.sol),
  ]);
  const xmr = aggregateValid(ASSETS.xmr, xmrValid);
  const sol = aggregateValid(ASSETS.sol, solValid);
  if (!xmr || !sol) return null;

  // Additionally compare same-source ratios. This prevents a fast stale leg on
  // one provider and a fast stale opposite leg on another from passing as two
  // superficially valid medians during a sharp market move.
  const solBySource = new Map(solValid.map((v) => [v.src, v.price]));
  const ratios = xmrValid
    .filter((v) => solBySource.has(v.src))
    .map((v) => ({ src: v.src, price: v.price / solBySource.get(v.src) }));
  if (ratios.length < 2) return null;
  const ratioPrices = ratios.map((v) => v.price);
  const ratio = median(ratioPrices);
  const spreadBps = (Math.max(...ratioPrices) - Math.min(...ratioPrices)) / ratio * 10_000;
  if (!(ratio > 0) || spreadBps > DIVERGENCE_BPS) return null;

  const value = {
    ratio,
    xmrUsd: xmr.price,
    solUsd: sol.price,
    src: `median-ratio(${ratios.map((v) => v.src).join('+')})`,
    spreadBps,
  };
  cache.set('ratio:xmr-sol', { value, at: Date.now() });
  return value;
}
