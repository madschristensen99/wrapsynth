/**
 * pegBot.base.usdc.js — wsXMR/USDC pool price tracker for the Base
 * endogenous-CDP deployment.
 *
 * The pool is token0=USDC (6 decimals), token1=wsXMR (8 decimals).
 * Uniswap v3 sqrtPriceX96 therefore represents:
 *
 *   (sqrtP / 2^96)^2 = rawWsxmr / rawUsdc = 100 / (USDC per wsXMR)
 *
 * The bot compares pool price with an external XMR/USD reference and trades
 * toward that reference, capped by sqrtPriceLimitX96 at the target price:
 *   cur < target -> wsXMR too expensive -> sell wsXMR, price ratio up
 *   cur > target -> wsXMR too cheap    -> sell USDC,  price ratio down
 *
 * This is operational market infrastructure only. It never pushes a price into
 * the protocol; the endogenous oracle observes the pool on-chain.
 *
 * Run:  node pegBot.base.usdc.js
 * Env:
 *   PRIVATE_KEY                     required
 *   BASE_RPC_URLS                   comma-separated RPCs
 *   PEG_INTERVAL_MS                 default 10000
 *   PEG_DRIFT_BPS                   default 30
 *   PEG_MAX_TRADE_PCT               default 90 (% of relevant wallet balance)
 *   PEG_MIN_ETH                     default 0.0005
 *   PEG_PRIORITY_FEE_GWEI           default 0.001
 *   PEG_REFERENCE_XMR_USD           optional fixed reference for testing
 *   PEG_DRY_RUN=1                   log intended trades without sending them
 */

import 'dotenv/config';
import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadBaseManifest() {
    const manifestPath = process.env.BASE_DEPLOYMENT_MANIFEST
        || path.join(__dirname, '..', 'frontend', 'deployment.base.json');
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

const deployment = loadBaseManifest();
if (deployment.riskModel !== 'endogenous-multi-window-twap-gated-cdp') {
    throw new Error('deployment.base.json is not the endogenous-CDP deployment');
}

const RPC_URLS = (process.env.BASE_RPC_URLS || 'https://mainnet.base.org')
    .split(',').map(s => s.trim()).filter(Boolean);
const POOL = deployment.pool;
const ROUTER = deployment.uniSwapRouter || '0x2626664c2603336E57B271c5C0b26F421741e481';
const WSXMR = deployment.wsXMR;
const USDC = deployment.collateralAddress || deployment.usdc;
const POOL_FEE = Number(process.env.PEG_POOL_FEE || 3000);

const INTERVAL_MS = Number(process.env.PEG_INTERVAL_MS || 10000);
const DRIFT_BPS = Number(process.env.PEG_DRIFT_BPS || 30);
const HEARTBEAT_TICKS = Number(process.env.PEG_HEARTBEAT_TICKS || 6);
const MAX_TRADE_PCT = BigInt(process.env.PEG_MAX_TRADE_PCT || 90);
const MIN_ETH = ethers.parseEther(process.env.PEG_MIN_ETH || '0.0005');
const PRIORITY_FEE = ethers.parseUnits(process.env.PEG_PRIORITY_FEE_GWEI || '0.001', 'gwei');
const GAS_LIMIT = 700000n;
const Q96 = 1n << 96n;
const DRY_RUN = process.env.PEG_DRY_RUN === '1';

if (!/^0x[0-9a-fA-F]{40}$/.test(POOL || '') || !/^0x[0-9a-fA-F]{40}$/.test(WSXMR || '') || !/^0x[0-9a-fA-F]{40}$/.test(USDC || '')) {
    throw new Error('Base manifest missing valid pool/wsXMR/USDC addresses');
}

const provider = new ethers.JsonRpcProvider(RPC_URLS[0]);
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY || ethers.ZeroHash, provider);

const pool = new ethers.Contract(POOL, [
    'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
    'function liquidity() view returns (uint128)',
    'function token0() view returns (address)',
    'function token1() view returns (address)',
], provider);

const router = new ethers.Contract(ROUTER, [
    'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) external payable returns (uint256 amountOut)',
], wallet);

const erc20 = (address) => new ethers.Contract(address, [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
], wallet);
const wsxmr = erc20(WSXMR);
const usdc = erc20(USDC);

export function isqrt(n) {
    if (n < 2n) return n;
    let x = n;
    let y = (x + 1n) >> 1n;
    while (y < x) { x = y; y = (x + n / x) >> 1n; }
    return x;
}

/**
 * xmrPrice1e8 is the USD price scaled by 1e8. USDC is treated as $1.
 * raw token1/token0 = 1e8 / (priceUsd * 1e6) = 100 / priceUsd.
 */
export function targetSqrtForXmrPrice1e8(xmrPrice1e8) {
    if (xmrPrice1e8 <= 0n) throw new Error('price must be positive');
    return isqrt((10_000_000_000n * Q96 * Q96) / xmrPrice1e8);
}

/**
 * Approximate input required to move sqrtP from cur to tgt at constant active
 * liquidity L. Crossing range boundaries can change L; the loop recalculates
 * each pass. The small pool fee means the exact target may undershoot slightly.
 */
export function neededInputForTarget(up, liquidity, cur, tgt) {
    const L = BigInt(liquidity);
    cur = BigInt(cur);
    tgt = BigInt(tgt);
    if (cur === tgt) return 0n;
    if (L === 0n) return 1n;
    const ceilDiv = (a, b) => (a + b - 1n) / b;
    if (up) return ceilDiv(L * (tgt - cur), Q96);
    return ceilDiv(L * Q96 * Q96 * (cur - tgt), cur * tgt);
}

async function yahooXmrPrice() {
    const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/XMR-USD?interval=1d&range=1d', {
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    const json = await res.json();
    const price = json?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (!price) throw new Error('no Yahoo XMR-USD price');
    return Number(price);
}

async function coingeckoXmrPrice() {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd', {
        signal: AbortSignal.timeout(8000),
    });
    const json = await res.json();
    const price = json?.monero?.usd;
    if (!price) throw new Error('no CoinGecko monero price');
    return Number(price);
}

let referenceCache = null;
let referenceAt = 0;
async function fetchReferenceXmrUsd() {
    if (process.env.PEG_REFERENCE_XMR_USD) {
        return { price: Number(process.env.PEG_REFERENCE_XMR_USD), src: 'env' };
    }
    if (referenceCache && Date.now() - referenceAt < 45000) return referenceCache;
    for (const [src, fn] of [['yahoo', yahooXmrPrice], ['coingecko', coingeckoXmrPrice]]) {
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

async function feeOverrides() {
    const block = await provider.getBlock('latest');
    const baseFee = block?.baseFeePerGas || PRIORITY_FEE;
    return {
        maxPriorityFeePerGas: PRIORITY_FEE,
        maxFeePerGas: baseFee * 2n + PRIORITY_FEE,
    };
}

let busy = false;
let tickCount = 0;

async function tick() {
    if (busy) return;
    busy = true;
    tickCount++;
    try {
        const reference = await fetchReferenceXmrUsd();
        if (!reference || !(reference.price > 0)) {
            console.log('[peg-base-usdc] no XMR reference price — skipping');
            return;
        }

        const [slot, liquidity, token0, token1] = await Promise.all([
            pool.slot0(), pool.liquidity(), pool.token0(), pool.token1(),
        ]);
        if (token0.toLowerCase() !== USDC.toLowerCase() || token1.toLowerCase() !== WSXMR.toLowerCase()) {
            console.log('[peg-base-usdc] manifest token order mismatch — refusing to trade');
            return;
        }

        const xmrP1e8 = BigInt(Math.round(reference.price * 1e8));
        const cur = BigInt(slot[0]);
        const tgt = targetSqrtForXmrPrice1e8(xmrP1e8);
        const diff = cur > tgt ? cur - tgt : tgt - cur;
        const drift = Number(diff * 10000n / tgt);

        if (drift < DRIFT_BPS) {
            if (tickCount % HEARTBEAT_TICKS === 0) {
                console.log(`[peg-base-usdc] ok — drift ${drift}bps (<${DRIFT_BPS}) | XMR $${reference.price.toFixed(2)} (${reference.src}) | tick ${slot[1]} | L ${liquidity}`);
            }
            return;
        }

        const eth = await provider.getBalance(wallet.address);
        if (eth < MIN_ETH) {
            console.log(`[peg-base-usdc] LOW GAS: ${ethers.formatEther(eth)} ETH — skipping`);
            return;
        }

        const up = cur < tgt;
        const inputToken = up ? wsxmr : usdc;
        const inputSymbol = up ? 'wsXMR' : 'USDC';
        const need = neededInputForTarget(up, liquidity, cur, tgt);
        const balance = await inputToken.balanceOf(wallet.address);
        const maxIn = balance * MAX_TRADE_PCT / 100n;
        const amountIn = need < maxIn ? need : maxIn;
        if (amountIn <= 0n) {
            console.log(`[peg-base-usdc] drift ${drift}bps but no ${inputSymbol} balance — skipping`);
            return;
        }

        console.log(`[peg-base-usdc] drift ${drift}bps | XMR $${reference.price.toFixed(2)} (${reference.src}) | ${up ? 'sell wsXMR (price up)' : 'sell USDC (price down)'} amountIn=${amountIn} need=${need} L=${liquidity}`);

        if (DRY_RUN) {
            console.log('[peg-base-usdc] dry run — not sending swap');
            return;
        }

        const allowance = await inputToken.allowance(wallet.address, ROUTER);
        if (allowance < amountIn) {
            const approveTx = await inputToken.approve(ROUTER, ethers.MaxUint256, await feeOverrides());
            console.log(`[peg-base-usdc] approve ${inputSymbol}: ${approveTx.hash}`);
            await approveTx.wait();
        }

        const tx = await router.exactInputSingle({
            tokenIn: up ? WSXMR : USDC,
            tokenOut: up ? USDC : WSXMR,
            fee: POOL_FEE,
            recipient: wallet.address,
            amountIn,
            amountOutMinimum: 0,
            sqrtPriceLimitX96: tgt,
        }, { gasLimit: GAS_LIMIT, ...(await feeOverrides()) });
        console.log(`[peg-base-usdc] swap tx: ${tx.hash}`);
        const receipt = await tx.wait();
        const after = await pool.slot0();
        console.log(`[peg-base-usdc] done gas=${receipt.gasUsed} new tick ${after[1]} sqrtP ${after[0]}`);
    } catch (error) {
        console.log('[peg-base-usdc] error:', (error?.shortMessage || error?.message || String(error)).slice(0, 180));
    } finally {
        busy = false;
    }
}

async function main() {
    if (!process.env.PRIVATE_KEY) {
        console.error('PRIVATE_KEY required in .env');
        process.exit(1);
    }
    console.log(`[peg-base-usdc] tracking wsXMR/USDC Base pool ${POOL}`);
    console.log(`[peg-base-usdc] wallet ${wallet.address} | drift>${DRIFT_BPS}bps every ${INTERVAL_MS / 1000}s${DRY_RUN ? ' | DRY RUN' : ''}`);
    await tick();
    setInterval(tick, INTERVAL_MS);
}

// This file is operationally a script. PM2's fork wrapper does not always
// preserve the direct-script argv shape reliably enough for an equality test,
// so autostart unless a test explicitly opts out before importing the module.
if (process.env.PEG_BOT_TEST_MODE !== '1') {
    main();
}
