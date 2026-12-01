// Pure math helpers for Co-LP quote generation. Kept separate from server.js
// so the sensitive decimal/ordering logic can be unit-tested without starting
// the LP server or opening Monero wallets.

export const Q192 = 2n ** 192n;

export function ceilDiv(a, b) {
  if (b <= 0n) throw new Error('division denominator must be positive');
  return a / b + (a % b === 0n ? 0n : 1n);
}

function token0IsCollateral(collateralToken, wsxmrToken) {
  return collateralToken.toLowerCase() < wsxmrToken.toLowerCase();
}

/**
 * Convert atomic wsXMR into raw collateral units at a Uniswap V3 sqrtPriceX96.
 * sqrtPriceX96 already encodes the pool's raw token-unit ratio, so no extra
 * decimal scaling is needed here:
 * - token0=wsXMR: collateralRaw = wsxmrRaw * token1/token0
 * - token0=collateral: collateralRaw = wsxmrRaw / (token1/token0)
 * The result is rounded up in the LP's favor.
 */
export function collateralForWsxmrAtSqrtPrice(wsxmrAmount, sqrtPriceX96, collateralToken, wsxmrToken) {
  wsxmrAmount = BigInt(wsxmrAmount);
  sqrtPriceX96 = BigInt(sqrtPriceX96);
  if (wsxmrAmount <= 0n) throw new Error('wsxmrAmount must be positive');
  if (sqrtPriceX96 <= 0n) throw new Error('sqrtPriceX96 must be positive');
  const priceNumerator = sqrtPriceX96 * sqrtPriceX96;
  if (token0IsCollateral(collateralToken, wsxmrToken)) {
    return ceilDiv(wsxmrAmount * Q192, priceNumerator);
  }
  return ceilDiv(wsxmrAmount * priceNumerator, Q192);
}

/**
 * Human-collateral-per-human-wsXMR converted into raw collateral units per
 * atomic wsXMR unit. Example at $420 XMR with 6-decimal USDC collateral:
 * 420 * 10^(6-8) = 4.2 raw USDC per atomic wsXMR.
 */
export function rawCollateralPerAtomicWsxmr(xmrUsd, collateralUsd, collateralDecimals, wsxmrDecimals) {
  const ratio = Number(xmrUsd) / Number(collateralUsd);
  const scaled = ratio * (10 ** (Number(collateralDecimals) - Number(wsxmrDecimals)));
  if (!Number.isFinite(scaled) || scaled <= 0) throw new Error('invalid fair price ratio');
  return scaled;
}

/**
 * Return the pool raw token1/token0 price corresponding to the fair human
 * price. If collateral is token0 the pool price is wsXMR-per-collateral and
 * therefore the inverse of collateral-per-wsXMR.
 */
export function rawPoolPriceForFairQuote(xmrUsd, collateralUsd, collateralDecimals, wsxmrDecimals, collateralToken, wsxmrToken) {
  const collPerWsxmr = rawCollateralPerAtomicWsxmr(xmrUsd, collateralUsd, collateralDecimals, wsxmrDecimals);
  return token0IsCollateral(collateralToken, wsxmrToken) ? 1 / collPerWsxmr : collPerWsxmr;
}

/** Nearest valid integer tick for a raw token1/token0 price. */
export function tickFromRawPoolPrice(rawPrice) {
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) throw new Error('raw pool price must be positive');
  return Math.round(Math.log(rawPrice) / Math.log(1.0001));
}

/**
 * Convert atomic wsXMR to raw collateral using a normalized reference price
 * scaled by 1e18 (collateral per one whole wsXMR) and the hub collateralScale
 * (10^(18-collateralDecimals)). Rounds up in the LP's favor.
 */
export function collateralForWsxmrAtReferencePrice(wsxmrAmount, referencePrice18, collateralScale) {
  wsxmrAmount = BigInt(wsxmrAmount);
  referencePrice18 = BigInt(referencePrice18);
  collateralScale = BigInt(collateralScale);
  if (referencePrice18 <= 0n) throw new Error('reference price must be positive');
  if (collateralScale <= 0n) throw new Error('collateralScale must be positive');
  return ceilDiv(wsxmrAmount * referencePrice18, 100000000n * collateralScale);
}

/** Convert floating human USD references to a conservative 1e18 fixed-point ratio. */
export function referencePrice18FromHumanRatio(xmrUsd, collateralUsd) {
  const ratio = Number(xmrUsd) / Number(collateralUsd);
  if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('invalid human price ratio');
  return BigInt(Math.ceil(ratio * 1e18));
}
