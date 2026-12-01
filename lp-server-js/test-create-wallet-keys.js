// Regression test for Monero wallet key generation encoding.
// Private keys must be canonical little-endian scalars suitable for wallet-rpc
// generate_from_keys; the derived address must use the same scalar encoding.

import assert from 'assert/strict';
import { generateKeys, deriveAddress } from './create-monero-wallet.js';

const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
const keys = generateKeys();

assert.equal(keys.spendKey.length, 64, 'spend key must be 32 bytes hex');
assert.equal(keys.viewKey.length, 64, 'view key must be 32 bytes hex');

function scalarLe(hex) {
  return BigInt('0x' + Buffer.from(hex, 'hex').reverse().toString('hex'));
}
assert.ok(scalarLe(keys.spendKey) < ED25519_L, 'spend key must be canonical mod l');
assert.ok(scalarLe(keys.viewKey) < ED25519_L, 'view key must be canonical mod l');

const address = await deriveAddress(keys.spendKey, keys.viewKey);
assert.equal(address.length, 95, 'standard Monero address length');
assert.equal(address[0], '4', 'mainnet standard Monero address prefix');

console.log('[SUCCESS] generated Monero wallet keys are canonical little-endian scalars');
