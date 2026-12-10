// L5 regression: LP-side engagement must reject invalid/torsioned user keys
// before creating an interactive mint/burn obligation.
import assert from 'node:assert/strict';
import { isCanonicalPrimeOrderPoint } from '../moneroCrypto.js';

const basepoint = '5866666666666666666666666666666666666666666666666666666666666666';
assert.equal(isCanonicalPrimeOrderPoint(basepoint), true);
assert.equal(isCanonicalPrimeOrderPoint('00'.repeat(32)), false, 'non-canonical/small-order zero encoding');
assert.equal(isCanonicalPrimeOrderPoint('01' + '00'.repeat(31)), false, 'identity point');
assert.equal(isCanonicalPrimeOrderPoint('ff'.repeat(32)), false, 'invalid encoding');
assert.equal(isCanonicalPrimeOrderPoint(''), false, 'empty input');
console.log('monero-key-validation-ok');
