import assert from 'assert';

process.env.PEG_BOT_TEST_MODE = '1';
const { targetSqrtForXmrPrice1e8, neededInputForTarget } = await import('./pegBot.base.usdc.js');

const Q96 = 1n << 96n;
const sqrtAt393 = targetSqrtForXmrPrice1e8(393n * 100_000_000n);
const sqrtAt400 = targetSqrtForXmrPrice1e8(400n * 100_000_000n);

// Higher XMR/USD means a lower raw wsXMR/USDC ratio because wsXMR is token1.
assert(sqrtAt393 > sqrtAt400, 'target sqrt must decrease as XMR/USD rises');

// At exactly $400 the raw ratio is 100/400 = 0.25, so sqrt ratio is 0.5*2^96.
const expected400 = Q96 / 2n;
const err400 = sqrtAt400 > expected400 ? sqrtAt400 - expected400 : expected400 - sqrtAt400;
assert(err400 <= 1n, 'integer sqrt at $400 should be exact within rounding');

assert.strictEqual(neededInputForTarget(true, 0n, 1000n, 2000n), 1n, 'empty active range uses dust input');
assert.strictEqual(neededInputForTarget(true, 1000n, 1000n, 1000n), 0n, 'no movement needs no input');
assert(neededInputForTarget(true, 13_147_854n, sqrtAt400 - 1000n, sqrtAt400) > 0n, 'up input positive');
assert(neededInputForTarget(false, 13_147_854n, sqrtAt400 + 1000n, sqrtAt400) > 0n, 'down input positive');

console.log('pegBot Base USDC math tests passed');
