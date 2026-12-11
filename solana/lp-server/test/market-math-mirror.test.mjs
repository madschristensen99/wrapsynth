import assert from 'node:assert/strict';
import { kickBacking, rateLimitedPriceIntegral } from '../../client/marketMath.js';

// M1 mirror regression: oracle-disabled static backing is a fixed 70% haircut
// of deployed face, independent of pool TWAP availability/direction. Keepers
// and UI risk displays must not silently use the oracle-active valuation path.
const vault = {
  collateralAmount: 100n,
  lockedCollateral: 10n,
  burnLockedCollateral: 5n,
  deployedCollateral: 1000n,
  coLpShares: 1000n,
};
const staticPool = { oracleEnabled: 0, buckets: [], totalShares: 0n };
assert.equal(kickBacking(staticPool, vault, 0, false), 795n);

// Once governance enables the oracle, unavailable windows fail closed to zero
// deployed backing rather than using the static haircut.
const oraclePool = { ...staticPool, oracleEnabled: 1 };
assert.equal(kickBacking(oraclePool, vault, 0, true), 95n);

// M2 mirror regression: the production 1bp/s input clamp turns a 2x five-second
// spike into only a 0.05% reference move.
const [integral, end] = rateLimitedPriceIntegral(1_000_000_000n, 2_000_000_000n, 5);
assert.equal(end, 1_000_500_000n);
assert.equal(integral, 5_001_250_000n);

console.log('market-math-mirror-ok');
