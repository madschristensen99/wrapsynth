// Regression coverage for encrypted-at-rest hot secret ledgers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapsynth-store-test-'));
const file = path.join(dir, 'lp-secrets.json');
process.env.LP_STORE_KEY = '0123456789abcdef'.repeat(4);
const { JsonStore } = await import('../src/store.js');

const store = new JsonStore(file);
store.set('mint-a', { lpSecret: 'ab'.repeat(32), depositWalletPassword: 'random-per-mint' });
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.equal(raw.encrypted, true);
assert.equal(raw.format, 'wrapsynth-lp-store-v1');
assert.equal(typeof raw.data, 'string');
assert.ok(!JSON.stringify(raw).includes('ab'.repeat(32)), 'ciphertext must not contain plaintext secret');
assert.equal(fs.statSync(file).mode & 0o777, 0o600);

const reread = new JsonStore(file);
assert.equal(reread.get('mint-a').lpSecret, 'ab'.repeat(32));
assert.equal(reread.get('mint-a').depositWalletPassword, 'random-per-mint');

// M3 regression: a wrong key is an authentication failure and must never fall
// back to an empty in-memory ledger that loses every in-flight reveal secret.
process.env.LP_STORE_KEY = 'f'.repeat(64);
assert.throws(
  () => new JsonStore(file),
  /cannot be authenticated\/decrypted|refusing to start empty/,
);
process.env.LP_STORE_KEY = '0123456789abcdef'.repeat(4);
assert.equal(new JsonStore(file).get('mint-a').lpSecret, 'ab'.repeat(32));
console.log('store-encryption-ok');
