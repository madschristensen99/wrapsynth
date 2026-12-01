import assert from 'node:assert/strict';
import {
  collateralForWsxmrAtReferencePrice,
  collateralForWsxmrAtSqrtPrice,
  rawPoolPriceForFairQuote,
  tickFromRawPoolPrice,
} from './colpQuoteMath.js';

const wsxmr = '0x1000000000000000000000000000000000000000';
const collateral = '0x2000000000000000000000000000000000000000';
const Q96 = 2n ** 96n;

// Normalized reference: 420 USDC per wsXMR, USDC 6 decimals => scale 1e12.
const amount1Wsxmr = 100000000n;
const reference420 = 420n * 10n ** 18n;
assert.equal(
  collateralForWsxmrAtReferencePrice(amount1Wsxmr, reference420, 10n ** 12n),
  420000000n,
  '1 wsXMR at $420 must require 420e6 raw USDC'
);
assert.equal(
  collateralForWsxmrAtReferencePrice(1n, reference420, 10n ** 12n),
  5n,
  'atomic rounding must round up in the LP favor (4.2 raw USDC -> 5)'
);

// Raw pool price token1/token0 = 4.2 when wsXMR is token0 and USDC token1.
const sqrt = BigInt(Math.floor(Math.sqrt(4.2) * Number(Q96)));
const fromPool = collateralForWsxmrAtSqrtPrice(amount1Wsxmr, sqrt, collateral, wsxmr);
assert.ok(fromPool >= 419999000n && fromPool <= 420001000n, `sqrt conversion near 420e6, got ${fromPool}`);

// Inverting token ordering must produce the same economic collateral amount.
const inverseSqrt = BigInt(Math.floor(Math.sqrt(1 / 4.2) * Number(Q96)));
const fromInversePool = collateralForWsxmrAtSqrtPrice(amount1Wsxmr, inverseSqrt, wsxmr, collateral);
assert.ok(fromInversePool >= 419999000n && fromInversePool <= 420001000n, `inverse sqrt conversion near 420e6, got ${fromInversePool}`);

// Fair raw price: 4.2 when wsXMR is token0, 1/4.2 when collateral is token0.
assert.equal(rawPoolPriceForFairQuote(420, 1, 6, 8, collateral, wsxmr), 4.2);
assert.ok(Math.abs(rawPoolPriceForFairQuote(420, 1, 6, 8, wsxmr, collateral) - (1 / 4.2)) < 1e-12);
assert.equal(tickFromRawPoolPrice(1.0001), 1);

console.log('co-LP quote math tests passed');
