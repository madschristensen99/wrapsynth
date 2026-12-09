// Display-only market prices (XMR-USD, collateral-USD).
//
// The protocol reads no trusted third-party oracle: no transaction path,
// capacity check, or settlement ever reads these values. They exist purely
// for UI context — vault cards, peg displays, preview math. LP-declared
// threshold floors, the endogenous market-risk engine, and auction-discovered
// execution prices are the only rates the contracts honor.
//
// Sources (in order): Yahoo Finance quote endpoints, then CoinGecko.
// Per-chain collateral tickers live in CHAINS[key].collateral.priceProxy.

import { getActiveChain } from './config.js?v=3.74';

// Default proxy tickers per collateral symbol — override via
// CHAINS[key].collateral.priceProxy = { yahoo, coingecko }.
const DEFAULT_PROXIES = {
    QQQB: { yahoo: 'QQQ', coingecko: null },               // QQQ ETF proxy
    cbBTC: { yahoo: 'BTC-USD', coingecko: 'bitcoin' },
    SPY: { yahoo: 'SPY', coingecko: null },
    sDAI: { yahoo: null, coingecko: 'dai' },
    DAI: { yahoo: null, coingecko: 'dai' },
    USDC: { fixedUsd: 1 },
    SOL: { yahoo: 'SOL-USD', coingecko: 'solana' },
};
const XMR_PROXIES = { yahoo: 'XMR-USD', coingecko: 'monero' };

let _cache = null;   // { xmr, coll, src }
let _cacheAt = 0;
const CACHE_MS = 45000;

function proxies() {
    const c = getActiveChain()?.collateral;
    const override = c?.priceProxy || {};
    const def = DEFAULT_PROXIES[c?.symbol] || {};
    return {
        xmrYahoo: XMR_PROXIES.yahoo,
        xmrCg: XMR_PROXIES.coingecko,
        collYahoo: override.yahoo ?? def.yahoo ?? null,
        collCg: override.coingecko ?? def.coingecko ?? null,
        collFixedUsd: override.fixedUsd ?? def.fixedUsd ?? null,
    };
}

// Same-origin proxies exist only in the local serve.mjs development server.
// The production site is static, so probing /api there just produces noisy
// 404s; Yahoo's direct endpoint has no CORS header and is guaranteed to fail
// in-browser. Use the proxy where it can exist, otherwise go straight to
// CORS-friendly fallbacks.
function canUseSameOriginApi() {
    return !/(^|\.)wrapsynth\.com$/.test(window.location.hostname);
}

async function yahooPrice(symbol) {
    if (canUseSameOriginApi()) {
        try {
            const res = await fetch(`/api/yahoo?symbol=${encodeURIComponent(symbol)}`, { signal: AbortSignal.timeout(8000) });
            if (res.ok) {
                const j = await res.json();
                const p = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
                if (p) return p;
            }
        } catch { /* proxy unavailable — Yahoo direct is not browser-usable */ }
    }
    throw new Error(`no browser-usable Yahoo price for ${symbol}`);
}

async function cgPrices(ids) {
    if (canUseSameOriginApi()) {
        try {
            const res = await fetch(`/api/price?ids=${ids.join(',')}&vs_currencies=usd`, { signal: AbortSignal.timeout(8000) });
            if (res.ok) {
                const j = await res.json();
                return ids.map(id => j[id]?.usd);
            }
        } catch { /* proxy unavailable — try direct */ }
    }
    const res = await fetch(
        `https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(',')}&vs_currencies=usd`,
        { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
    const j = await res.json();
    return ids.map(id => j[id]?.usd);
}

/**
 * Fetch display prices for the active chain.
 * Returns { xmr, coll, src } in USD (coll may be null when the asset has no
 * public proxy), or null when every source fails. Cached ~45s.
 */
export async function fetchDisplayPrices() {
    if (_cache && Date.now() - _cacheAt < CACHE_MS) return _cache;
    const { xmrYahoo, xmrCg, collYahoo, collCg, collFixedUsd } = proxies();
    if (collFixedUsd) {
        // Stable USD collateral: no collateral-leg market call needed. Still
        // fetch XMR normally; the fixed leg is display-only, never consensus.
        try {
            const xmr = await yahooPrice(xmrYahoo);
            if (xmr) {
                _cache = { xmr, coll: collFixedUsd, src: 'fixed-usd' };
                _cacheAt = Date.now();
                return _cache;
            }
        } catch { /* fall through */ }
        try {
            const [xmr] = await cgPrices([xmrCg]);
            if (xmr) {
                _cache = { xmr, coll: collFixedUsd, src: 'fixed-usd+coingecko' };
                _cacheAt = Date.now();
                return _cache;
            }
        } catch { /* exhausted */ }
        _cache = null;
        return null;
    }

    // Yahoo: one call per symbol.
    try {
        const xmr = await yahooPrice(xmrYahoo);
        const coll = collYahoo ? await yahooPrice(collYahoo) : null;
        if (xmr) {
            _cache = { xmr, coll, src: 'yahoo' };
            _cacheAt = Date.now();
            return _cache;
        }
    } catch (e) { /* fall through to CoinGecko */ }

    try {
        const ids = [xmrCg];
        if (collCg) ids.push(collCg);
        const [xmr, coll] = await cgPrices(ids);
        if (xmr) {
            _cache = { xmr, coll: coll ?? null, src: 'coingecko' };
            _cacheAt = Date.now();
            return _cache;
        }
    } catch (e) { /* exhausted */ }

    _cache = null;
    return null;
}

/** XMR-USD only — cheap single-symbol helper for quote previews. */
export async function fetchXmrUsd() {
    const p = await fetchDisplayPrices();
    return p ? p.xmr : null;
}
