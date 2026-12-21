// landing.js — live data for the landing page (index.html).
//
// Iterates every deployed chain (via config.js manifests) and renders:
//   - aggregate protocol metrics (supply / TVL / CR / vaults)
//   - a per-chain live card: DexScreener price, peg premium vs
//     off-chain spot, pool liquidity, 24h volume, on-chain TVL/supply/vaults
//   - the Deployments contract cards (with per-chain funding hints)
//   - the live XMR price inside the timeline panel
//
// Everything is best-effort: a dead RPC or a DexScreener outage degrades
// that card to "--" rather than blanking the page. DexScreener responses
// are cached in sessionStorage and refreshed every REFRESH_MS.

import { CHAINS, loadDeployment, experimentalChainsEnabled } from './config.js?v=3.98';
import { wireIconFallbacks } from './chainPicker.js?v=3.95';

const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));

const REFRESH_MS = 60_000;
const DEX_CACHE_MS = 60_000;

const getVaultAbi = [{
    name: 'getVault', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'lpAddress', type: 'address' }],
    outputs: [{ type: 'tuple', components: [
        { name: 'lpAddress', type: 'address' },
        { name: 'collateralShares', type: 'uint256' },
        { name: 'lockedCollateral', type: 'uint256' },
        { name: 'normalizedDebt', type: 'uint256' },
        { name: 'pendingDebt', type: 'uint256' },
        { name: 'thresholdSharesPerWsxmr', type: 'uint256' },
        { name: 'maxMintWsxmr', type: 'uint256' },
        { name: 'mintGriefingDeposit', type: 'uint256' },
        { name: 'mintFeeBps', type: 'uint16' },
        { name: 'burnRewardBps', type: 'uint16' },
        { name: 'liquidationNonce', type: 'uint256' },
        { name: 'mintNonce', type: 'uint256' },
        { name: 'minBurnAmount', type: 'uint256' },
        { name: 'active', type: 'bool' },
        { name: 'deployedCollateral', type: 'uint256' },
        { name: 'deployedWsxmr', type: 'uint256' },
        { name: 'maxCoLPRangeBps', type: 'uint16' },
        { name: 'mintTimeoutBlocks', type: 'uint256' },
        { name: 'burnTimeoutBlocks', type: 'uint256' },
        { name: 'pendingMintCount', type: 'uint256' }
    ]}]
}];

const state = {
    chains: {},   // key -> { cfg, D, client, onchain: {...}, dex: {...} }
    xmrUsd: 0,
};

function fmtUsd(v, dp = 2) {
    if (!isFinite(v)) return '--';
    if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
    return `$${v.toFixed(dp)}`;
}
function fmtNum(v, dp = 4) { return isFinite(v) ? v.toFixed(dp) : '--'; }

// ─── DexScreener ────────────────────────────────────────────────────────────

async function fetchDex(slug, pool) {
    const key = `dex:${slug}:${pool}`;
    try {
        const hit = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (hit && Date.now() - hit.ts < DEX_CACHE_MS) return hit.pair;
    } catch (e) {}
    const res = await fetch(`https://api.dexscreener.com/latest/dex/pairs/${slug}/${pool}`, { signal: AbortSignal.timeout(9000) });
    const json = await res.json();
    const pair = (json.pairs || [])[0] || null;
    if (pair) { try { sessionStorage.setItem(key, JSON.stringify({ ts: Date.now(), pair })); } catch (e) {} }
    return pair;
}

// ─── On-chain pool fallback ─────────────────────────────────────────────────
// DexScreener drops tiny pools from its index (the old Base wsXMR/cbBTC pool did this
// repeatedly). When a pair comes back null, derive the price + liquidity
// straight from the pool contract so the card never goes empty:
//   rawRate = (sqrtPriceX96 / 2^96)^2  = raw token1 per raw token0
//   human rate = rawRate * 10^(decimals0 - decimals1)
//   liquidity = balanceOf(token0)*p0Usd + balanceOf(token1)*p1Usd
// Volume/swaps genuinely can't be computed cheaply on-chain — they stay "--".

const poolSlot0Abi = 'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 fee, uint8 unlocked)';
const poolTokenAbi = 'function token0() view returns (address)';
const poolToken1Abi = 'function token1() view returns (address)';
const erc20ReadAbi = 'function balanceOf(address) view returns (uint256)';
const erc20DecAbi = 'function decimals() view returns (uint8)';

async function readPoolOnChain(key, cfg, D) {
    const { client, onchain } = state.chains[key];
    const pool = (D.pool && D.pool.uniswapV3Pool) || D.pool;
    if (!pool || typeof pool !== 'string') return null;
    const collUsd = onchain?.collUsd || 0;
    if (!collUsd) return null;
    try {
        const { formatUnits, parseAbi } = await import('./vendor/viem.js');
        const poolAbi = parseAbi([poolSlot0Abi, poolTokenAbi, poolToken1Abi]);
        const tokenAbi = parseAbi([erc20ReadAbi, erc20DecAbi]);
        // Resolve the pool first — the balance/decimals reads below target the
        // resolved token addresses and can't be built in the same Promise.all.
        const [slot, t0, t1] = await Promise.all([
            client.readContract({ address: pool, abi: poolAbi, functionName: 'slot0' }),
            client.readContract({ address: pool, abi: poolAbi, functionName: 'token0' }),
            client.readContract({ address: pool, abi: poolAbi, functionName: 'token1' }),
        ]);
        const [b0, b1, d0, d1] = await Promise.all([
            client.readContract({ address: t0, abi: tokenAbi, functionName: 'balanceOf', args: [pool] }),
            client.readContract({ address: t1, abi: tokenAbi, functionName: 'balanceOf', args: [pool] }),
            client.readContract({ address: t0, abi: tokenAbi, functionName: 'decimals' }),
            client.readContract({ address: t1, abi: tokenAbi, functionName: 'decimals' }),
        ]);
        const token0 = String(t0).toLowerCase();
        const token1 = String(t1).toLowerCase();
        const DC = D.contracts || D;
        const wsxmr = String(DC.wsXMR || '').toLowerCase();
        if (!wsxmr) return null;

        const sqrtP = Number(slot[0]);
        // (sqrtP/2^96)^2 is the RAW token1/token0 ratio — normalize by the
        // decimals gap (wsXMR 8 vs collateral 18) before pricing in USD.
        const price0 = Math.pow(sqrtP / Math.pow(2, 96), 2);
        const humanRate = price0 * Math.pow(10, Number(d0) - Number(d1)); // human token1 per human token0
        const wsxmrIsToken0 = token0 === wsxmr;
        const wsxmrUsd = wsxmrIsToken0 ? humanRate * collUsd : collUsd / humanRate;
        if (!isFinite(wsxmrUsd) || wsxmrUsd <= 0) return null;

        // Sanity bound: wsXMR tracks XMR 1:1, so the implied pool price should
        // sit near spot. A pool arbed/left at a boundary tick (seen on BNB:
        // price walked to min tick -> implied $1e31) must degrade to "--",
        // not print garbage. 5x band is generous for a thin pool.
        const spot = state.xmrUsd || state.chains[key].onchain?.xmrUsd || 0;
        if (spot > 0 && (wsxmrUsd < spot / 5 || wsxmrUsd > spot * 5)) {
            console.warn(`[Landing] ${key} pool fallback: implied wsXMR $${wsxmrUsd.toExponential(2)} vs spot $${spot} — rejecting`);
            return null;
        }

        const usdOf = (isWsxmr) => isWsxmr ? wsxmrUsd : collUsd;
        const liqUsd = parseFloat(formatUnits(b0, d0)) * usdOf(wsxmrIsToken0)
            + parseFloat(formatUnits(b1, d1)) * usdOf(!wsxmrIsToken0);

        return {
            priceUsd: String(wsxmrUsd),
            liquidity: { usd: String(liqUsd) },
            source: 'onchain',
        };
    } catch (e) {
        console.warn(`[Landing] ${key} pool fallback:`, e.message);
        return null;
    }
}

// Kraken public ticker is CORS-enabled (unlike CoinGecko) — the production
// static host has no /api proxy, so this is the live browser fallback.
const KRAKEN_PAIRS = { solana: 'SOLUSD', monero: 'XMRUSD', ethereum: 'ETHUSD', binancecoin: 'BNBUSD' };
async function fetchKrakenUsd(coingeckoId) {
    const pair = KRAKEN_PAIRS[coingeckoId];
    if (!pair) return 0;
    try {
        const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pair}`, { signal: AbortSignal.timeout(8000) });
        const j = await res.json();
        const data = j?.result && Object.values(j.result)[0];
        const p = data?.c?.[0];
        return p ? parseFloat(p) : 0;
    } catch (e) { return 0; }
}

// ─── On-chain reads ─────────────────────────────────────────────────────────

// Collateral USD price with fallbacks — Yahoo proxy -> CoinGecko proxy ->
// DexScreener token lookup. Returns 0 when every source fails.
async function fetchCollateralUsd(key, cfg) {
    const proxy = cfg.collateral?.priceProxy || {};
    const addr = cfg.collateral?.address;
    if (proxy.fixedUsd) return Number(proxy.fixedUsd);
    const canUseSameOriginApi = !/(^|\.)wrapsynth\.com$/.test(window.location.hostname);
    if (proxy.yahoo && canUseSameOriginApi) {
        try {
            // Same-origin proxy only — Yahoo blocks browser CORS on direct calls.
            const res = await fetch(`/api/yahoo?symbol=${encodeURIComponent(proxy.yahoo)}`, { signal: AbortSignal.timeout(8000) });
            if (res.ok) {
                const j = await res.json();
                const p = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
                if (p) return p;
            }
        } catch (e) { /* next source */ }
    }
    if (proxy.coingecko) {
        try {
            // coingecko blocks browser CORS — when the same-origin proxy is
            // absent, skip straight to the kraken fallback below.
            if (canUseSameOriginApi) {
                const res = await fetch(`/api/price?ids=${proxy.coingecko}&vs_currencies=usd`, { signal: AbortSignal.timeout(8000) });
                if (res.ok) {
                    const j = await res.json();
                    const p = j?.[proxy.coingecko]?.usd;
                    if (p) return p;
                }
            }
        } catch (e) { /* next source */ }
    }
    if (proxy.coingecko) {
        const p = await fetchKrakenUsd(proxy.coingecko);
        if (p) return p;
    }
    if (addr) {
        try {
            const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addr}`, { signal: AbortSignal.timeout(8000) });
            const j = await res.json();
            const pairs = (j.pairs || []).filter(p => p.chainId === (key === 'bnb' ? 'bsc' : key));
            const p = (pairs[0] || j.pairs?.[0])?.priceUsd;
            if (p) return parseFloat(p);
        } catch (e) { /* exhausted */ }
    }
    console.warn(`[Landing] ${key}: collateral price unavailable from all sources`);
    return 0;
}

async function readChainStats(key, client, hub, wsXMR, parseAbi, formatUnits) {
    const out = { supply: 0, vaults: 0, tvlUsd: 0, debtUsd: 0, xmrUsd: 0, collUsd: 0 };
    const [supply, vaultCount] = await Promise.all([
        client.readContract({ address: wsXMR, abi: parseAbi(['function totalSupply() external view returns (uint256)']), functionName: 'totalSupply' }),
        client.readContract({ address: hub, abi: parseAbi(['function getVaultCount() external view returns (uint256)']), functionName: 'getVaultCount' })
    ]);
    out.supply = parseFloat(formatUnits(supply, 8));
    out.vaults = Number(vaultCount);

    let collateralShares = 0n, debt = 0n;
    for (let i = 0; i < out.vaults; i++) {
        const vaultAddr = await client.readContract({ address: hub, abi: parseAbi(['function vaultList(uint256) external view returns (address)']), functionName: 'vaultList', args: [BigInt(i)] });
        const [vault, vaultDebt] = await Promise.all([
            client.readContract({ address: hub, abi: getVaultAbi, functionName: 'getVault', args: [vaultAddr] }),
            client.readContract({ address: hub, abi: parseAbi(['function getVaultDebt(address) external view returns (uint256)']), functionName: 'getVaultDebt', args: [vaultAddr] })
        ]);
        collateralShares += vault.collateralShares;
        debt += vaultDebt;
    }

    // Display-only market prices — off-chain
    // quotes are the only source for USD context (TVL, peg premium).
    // Fallback chain: Yahoo -> CoinGecko -> DexScreener token price. Without a
    // fallback a single blocked/failed source zeroes TVL while supply still shows.
    out.collUsd = await fetchCollateralUsd(key, state.chains[key].cfg).catch(() => 0);
    out.xmrUsd = state.xmrUsd || 0;

    // collateralShares are normalized 18-dec — human collateral = /1e18.
    out.tvlUsd = parseFloat(formatUnits(collateralShares, 18)) * out.collUsd;
    out.debtUsd = parseFloat(formatUnits(debt, 8)) * out.xmrUsd;
    return out;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

// Solana stats — wsXMR is a Token-2022 mint and vaults are Anchor accounts,
// read through the same bundled client the app workspace uses.
async function readSolanaStats(key) {
    const out = { supply: 0, vaults: 0, tvlUsd: 0, debtUsd: 0, xmrUsd: state.xmrUsd || 0, collUsd: 0 };
    const sdk = await import('./solana/sdk.js?v=23');
    const { conn, cfg: scfg, program } = sdk;
    const LAMPORTS = sdk.web3.LAMPORTS_PER_SOL;

    // Vault discovery without getProgramAccounts (blocked on Alchemy free
    // tier): vault PDAs are declared in deployment.solana.json and fetched
    // as single accounts.
    let vaultAddrs = [];
    try {
        const d = await (await fetch('./deployment.solana.json', { signal: AbortSignal.timeout(5000) })).json();
        vaultAddrs = d?.vaults || [];
    } catch {}

    // Batched single getMultipleAccountsInfo — parallel per-vault fetches
    // tripped the public devnet RPC per-method rate limit.
    const [supplyRes, vaultAccounts] = await Promise.all([
        conn.getTokenSupply(scfg.wsxmrMint, 'confirmed').catch(() => null),
        vaultAddrs.length
            ? program.account.vault.fetchMultiple(vaultAddrs.map((a) => new sdk.web3.PublicKey(a))).catch(() => [])
            : Promise.resolve([]),
    ]);
    const vaults = (vaultAccounts || []).filter(Boolean).map((account) => ({ account }));
    out.supply = parseFloat(supplyRes?.value?.uiAmountString || supplyRes?.value?.uiAmount || 0) || 0;
    out.vaults = vaults.length;

    let collateralRaw = 0n, debt = 0n;
    for (const v of vaults) {
        collateralRaw += BigInt(v.account.collateralAmount.toString());
        debt += BigInt(v.account.normalizedDebt.toString());
    }
    out.collUsd = await fetchCollateralUsd(key, state.chains[key].cfg).catch(() => 0);
    const collateralUnits = Number(collateralRaw) / 1e9; // WSOL lamports (collateralDecimals 9)
    out.tvlUsd = collateralUnits * out.collUsd;
    out.debtUsd = (Number(debt) / 1e8) * out.xmrUsd;
    return out;
}

// Solana uses the program-owned constant-product market rather than an external
// DexScreener-indexed AMM. Price is collateral per wsXMR implied by current
// reserves; with a USD-denominated collateral token this is displayable as USD.
async function readSolanaPoolPair(key) {
    try {
        const sdk = await import('./solana/sdk.js?v=23');
        const pool = await sdk.program.account.marketPool.fetch(sdk.cfg.marketPool);
        const collateral = Number(pool.collateralReserve.toString()) / 1e9; // WSOL lamports
        const wsxmr = Number(pool.wsxmrReserve.toString()) / 1e8;
        const collUsd = state.chains[key]?.onchain?.collUsd || 1;
        if (!(collateral > 0) || !(wsxmr > 0) || !(collUsd > 0)) return null;
        const priceUsd = (collateral / wsxmr) * collUsd;
        if (!isFinite(priceUsd) || priceUsd <= 0) return null;
        const liquidityUsd = collateral * collUsd + wsxmr * priceUsd;
        return {
            priceUsd: String(priceUsd),
            liquidity: { usd: String(liquidityUsd) },
            source: 'solana-internal-market',
        };
    } catch (e) {
        console.warn('[Landing] solana market read:', e.message);
        return null;
    }
}

function deploymentPool(D) {
    return (D.pool && D.pool.uniswapV3Pool) || D.pool || D.market?.pool;
}

function explorerAddressUrl(cfg, kind, addr) {
    const base = `${cfg.explorer}/${kind}/${addr}`;
    const cl = cfg.solana?.cluster;
    return cfg.evm === false && cl && !cl.startsWith('mainnet') ? `${base}?cluster=${cl}` : base;
}

function poolUrl(cfg, pool) {
    return cfg.dexscreenerSlug
        ? `https://dexscreener.com/${cfg.dexscreenerSlug}/${pool}`
        : explorerAddressUrl(cfg, 'address', pool);
}

// Chain logo + collateral-token logo as overlapping round badges
// (same visual idiom as the app's chain picker).
function iconPair(c, size = 22) {
    const badge = (src, letter, off) => src
        ? `<img src="${escapeHtml(src)}" alt="" style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;${off}background:#222" data-icon-size="${size}" data-fallback-letter="${escapeHtml(letter)}">`
        : `<span style="display:inline-flex;width:${size}px;height:${size}px;border-radius:50%;background:#444;color:#fff;align-items:center;justify-content:center;font-size:${size * .55}px;font-weight:700;${off}flex:none">${escapeHtml(letter)}</span>`;
    const collateralBadge = c.collateral.icon ? badge(c.collateral.icon, c.collateral.symbol[0], '') : '';
    const chainOffset = collateralBadge ? 'margin-left:-7px;border:2px solid #161621;' : '';
    return `<span style="display:inline-flex;align-items:center;flex:none">${collateralBadge}${badge(c.chainIcon, c.name[0], chainOffset)}</span>`;
}

function renderChainCard(key) {
    const { cfg, D } = state.chains[key];
    const DC = D.contracts || D;
    const hub = DC.wsXmrHub, wsXMR = DC.wsXMR;
    const pool = deploymentPool(D);
    return `
    <div class="cchain" id="cchain-${key}">
      <div class="cchain-head">
        ${iconPair(cfg)}
        <b>${cfg.name}</b>
        <span class="badge">wsXMR ⇄ ${cfg.collateral.symbol}</span>
        ${cfg.solana?.cluster ? `<span class="badge">${cfg.solana.cluster}</span>` : ''}
      </div>
      <div class="cprice">
        <span class="p" id="cp-${key}">--</span>
        <span class="prem" id="cm-${key}"></span>
      </div>
      <div class="crows">
        <div class="crow"><span>Pool liquidity</span><b id="cl-${key}">--</b></div>
        <div class="crow"><span>24h volume</span><b id="cv-${key}">--</b></div>
        <div class="crow"><span>24h swaps</span><b id="ct-${key}">--</b></div>
        <div class="crow"><span>wsXMR supply</span><b id="cs-${key}">--</b></div>
        <div class="crow"><span>Vault TVL</span><b id="ctv-${key}">--</b></div>
        <div class="crow"><span>Active vaults</span><b id="cav-${key}">--</b></div>
        <div class="crow"><span>Hub</span><b style="font-size:11px" title="${hub}">${hub.slice(0, 10)}…${hub.slice(-8)}</b></div>
      </div>
      <div class="cneed">${cfg.collateral.whatItIs || cfg.collateral.name} · ${cfg.acquire?.gasHint || ''}</div>
      <div class="clinks">
        ${pool ? `<a href="${poolUrl(cfg, pool)}" target="_blank" rel="noopener">${cfg.evm === false ? 'Pool' : 'Trade'} ↗</a>` : ''}
        <a href="${explorerAddressUrl(cfg, 'address', hub)}" target="_blank" rel="noopener">Hub ↗</a>
        <a href="${explorerAddressUrl(cfg, 'token', wsXMR)}" target="_blank" rel="noopener">wsXMR ↗</a>
        <a href="#" data-copy-hub="${escapeHtml(hub)}">Copy</a>
        <a href="app.html?chain=${key}${cfg.experimental ? '&experimental=1' : ''}">Mint →</a>
      </div>
    </div>`;
}

function copyHubAddr(addr, btn) {
    navigator.clipboard.writeText(addr).then(() => {
        const old = btn.textContent;
        btn.textContent = 'Copied ✓'; btn.style.color = 'var(--teal)';
        setTimeout(() => { btn.textContent = old; btn.style.color = ''; }, 1400);
    }).catch(() => {});
};

// Roadmap card — upcoming deployments that don't have a manifest yet.
function renderSoonCard() {
    // Once the solana manifest targets mainnet-beta the "coming soon" card is
    // obsolete — the live chain card above IS the mainnet deployment.
    const solCfg = state.chains?.solana?.cfg;
    if ((solCfg?.solana?.cluster || '').startsWith('mainnet')) return '';
    const betaLive = (solCfg?.solana?.cluster || '') === 'devnet';
    return `
    <div class="cchain soon">
      <div class="cchain-head">
        ${iconPair({ chainIcon: 'assets/chains/solana.png', name: 'Solana', collateral: { icon: 'assets/tokens/sol.png', symbol: 'SOL' } })}
        <b>Solana Mainnet</b>
        <span class="badge soon-badge">coming soon</span>
      </div>
      <div class="cprice"><span class="p">--</span><span class="prem">wsXMR ⇄ SOL</span></div>
      <div class="cneed" style="margin-top:14px">${betaLive ? 'Solana devnet is live above — mainnet deployment is the next target once the auction model is proven in production.' : 'Mainnet deployment is the next target once the auction model is proven in production.'}</div>
    </div>`;
}


function applyDexToCard(key, pair) {
    const el = (id) => document.getElementById(id + key);
    if (!pair) return;
    const px = parseFloat(pair.priceUsd || 'NaN');
    if (el('cp-')) el('cp-').textContent = isFinite(px) ? `$${px.toFixed(2)}` : '--';
    if (el('cl-')) el('cl-').textContent = fmtUsd(parseFloat(pair.liquidity?.usd || 'NaN'));
    if (el('cv-')) el('cv-').textContent = fmtUsd(parseFloat(pair.volume?.h24 || 'NaN'));
    const t = pair.txns?.h24;
    if (el('ct-')) el('ct-').textContent = t ? String((t.buys || 0) + (t.sells || 0)) : '--';

    // Peg premium vs off-chain XMR spot — display only
    const spot = state.xmrUsd || state.chains[key].onchain?.xmrUsd;
    const prem = el('cm-');
    if (prem && isFinite(px) && spot > 0) {
        const pct = (px / spot - 1) * 100;
        prem.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% vs spot`;
        prem.className = 'prem ' + (Math.abs(pct) < 1 ? 'on' : pct > 0 ? 'hi' : 'lo');
    }
}

function applyOnchainToCard(key, s) {
    const el = (id) => document.getElementById(id + key);
    if (el('cs-')) el('cs-').textContent = s.supply < 0.01 ? s.supply.toFixed(8) : s.supply.toFixed(4);
    if (el('ctv-')) el('ctv-').textContent = fmtUsd(s.tvlUsd);
    if (el('cav-')) el('cav-').textContent = String(s.vaults);
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const { createPublicClient, http, formatUnits, parseAbi, fallback } =
        await import('./vendor/viem.js');

    const live = document.getElementById('chain-live');

    const includeExperimental = experimentalChainsEnabled();
    for (const key of Object.keys(CHAINS)) {
        const cfg = CHAINS[key];
        if (cfg.experimental && !includeExperimental) continue;
        const D = await loadDeployment(key).catch(() => null);
        if (!D) continue;
        const DC = D.contracts || D;
        if (!DC.wsXmrHub || !DC.wsXMR) continue;
        if (cfg.evm === false) {
            // Non-EVM chain (Solana) — no viem client; stats come from
            // readSolanaStats() below via the web3.js bundle.
            state.chains[key] = { cfg, D, client: null };
            continue;
        }
        state.chains[key] = {
            cfg, D,
            client: createPublicClient({
                chain: { id: cfg.chainId, name: cfg.name, nativeCurrency: cfg.nativeCurrency, rpcUrls: { default: { http: cfg.rpcUrls } } },
                transport: fallback(cfg.rpcUrls.map(u => http(u)))
            })
        };
    }

    const keys = Object.keys(state.chains);
    const chainsEl = document.getElementById('stat-chains');
    if (chainsEl) chainsEl.textContent = String(keys.length);

    // Skeletons first so layout doesn't jump
    if (live) {
        live.innerHTML = keys.map(renderChainCard).join('') + renderSoonCard();
        wireIconFallbacks(live);
        live.querySelectorAll('[data-copy-hub]').forEach((link) => {
            link.addEventListener('click', (event) => {
                event.preventDefault();
                copyHubAddr(link.dataset.copyHub || '', link);
            });
        });
    }

    // XMR spot: CoinGecko — display only (protocol risk uses endogenous pool pricing)
    try {
        const canUseSameOriginApi = !/(^|\.)wrapsynth\.com$/.test(window.location.hostname);
        if (canUseSameOriginApi) {
            const res = await fetch('/api/price?ids=monero&vs_currencies=usd', { signal: AbortSignal.timeout(8000) });
            if (res.ok) {
                const j = await res.json();
                state.xmrUsd = j.monero?.usd || 0;
            }
        }
    } catch (e) {}
    if (!state.xmrUsd) state.xmrUsd = await fetchKrakenUsd('monero');
    const tl = document.getElementById('tl-xmr-price');

    // Per-chain reads + dex, all independent
    let totalSupply = 0, totalVaults = 0, tvlUSD = 0, debtUSD = 0;
    async function refreshDex() {
        await Promise.all(keys.map(async (key) => {
            const { cfg, D } = state.chains[key];
            const pool = deploymentPool(D);
            if (cfg.evm === false) {
                const pair = await readSolanaPoolPair(key);
                if (pair) {
                    state.chains[key].dex = pair;
                    applyDexToCard(key, pair);
                }
                return;
            }
            if (!cfg.dexscreenerSlug || !pool) return;
            try {
                let pair = await fetchDex(cfg.dexscreenerSlug, pool);
                // DexScreener drops tiny pools from its index — fall back to
                // the on-chain pool read so the card never goes empty.
                if (!pair) pair = await readPoolOnChain(key, cfg, D);
                state.chains[key].dex = pair;
                applyDexToCard(key, pair);
            } catch (e) { console.warn(`[Landing] ${key} dex:`, e); }
        }));
    }

    // On-chain stats FIRST — the DexScreener fallback needs the display
    // collateral price (onchain.collUsd), so it can't race ahead of these.
    await Promise.all(keys.map(async (key) => {
        const { client, D } = state.chains[key];
        const DC = D.contracts || D;
        try {
            const s = client
                ? await readChainStats(key, client, DC.wsXmrHub, DC.wsXMR, parseAbi, formatUnits)
                : await readSolanaStats(key);
            state.chains[key].onchain = s;
            applyOnchainToCard(key, s);
            totalSupply += s.supply; totalVaults += s.vaults;
            tvlUSD += s.tvlUsd; debtUSD += s.debtUsd;
        } catch (e) { console.warn(`[Landing] ${key} onchain:`, e); }
    }));

    // Dex now — the per-chain fallback has display prices available.
    await refreshDex();

    // Retry the on-chain pool fallback for any chain DexScreener missed
    // (their index drops tiny pools; first pass may have raced the stats).
    await Promise.all(keys.map(async (key) => {
        if (state.chains[key].cfg.evm === false) return;
        if (state.chains[key].dex || !state.chains[key].onchain?.collUsd) return;
        const { cfg, D } = state.chains[key];
        const pair = await readPoolOnChain(key, cfg, D).catch(() => null);
        if (pair) { state.chains[key].dex = pair; applyDexToCard(key, pair); }
    }));

    if (!state.xmrUsd) state.xmrUsd = keys.map(k => state.chains[k].onchain?.xmrUsd).find(v => v > 0) || 0;
    if (tl && state.xmrUsd) tl.textContent = `$${Math.round(state.xmrUsd)}`;

    // Aggregates
    const supplyEl = document.getElementById('stat-supply');
    if (supplyEl) supplyEl.textContent = totalSupply < 0.01 ? totalSupply.toFixed(8) : totalSupply.toFixed(3);
    const tvlEl = document.getElementById('stat-tvl');
    if (tvlEl) tvlEl.textContent = fmtUsd(tvlUSD);
    const vaultsEl = document.getElementById('stat-active-vaults');
    if (vaultsEl) vaultsEl.textContent = String(totalVaults);
    const crEl = document.getElementById('stat-collateral-ratio');
    if (crEl) {
        const cr = debtUSD > 0 ? (tvlUSD / debtUSD) * 100 : 0;
        crEl.textContent = debtUSD === 0 ? '—' : (cr > 9999 ? '>9,999%' : `${Math.round(cr)}%`);
    }

    // Re-apply dex so premiums pick up spot prices that landed after dex did
    keys.forEach(k => { if (state.chains[k].dex) applyDexToCard(k, state.chains[k].dex); });

    setInterval(refreshDex, REFRESH_MS);
}

main().catch(err => console.warn('[Landing] init failed:', err));
