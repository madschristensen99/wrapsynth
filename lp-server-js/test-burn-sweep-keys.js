/**
 * Known-answer/endianness regression test for burn reversal recovery keys.
 *
 * Verifies that deriveBurnSharedRecoveryKeys() treats userSecret and lpSecret as
 * big-endian EVM uint256 scalars (matching BurnSettlementFacet and burnHandler.js),
 * derives the exact shared address used for the XMR lock, and emits little-endian
 * Monero wallet keys. Run: node test-burn-sweep-keys.js
 */

import * as ed from '@noble/ed25519';
import * as ethers from 'ethers';
import { createHash } from 'crypto';
import { deriveBurnSharedRecoveryKeys } from './moneroWallet.js';
import { computeBurnAddress } from './moneroCrypto.js';

if (!ed.etc.sha512Sync) {
  ed.etc.sha512Sync = (...m) => createHash('sha512').update(Buffer.concat(m)).digest();
}

const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const userSecret = '0x' + '11'.repeat(32);
const lpSecret = '0x' + '22'.repeat(32);

function le32(n) {
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
}

function scalarFromLeBytes(bytes) {
  return BigInt('0x' + Buffer.from(bytes).reverse().toString('hex')) % L;
}

const userScalar = BigInt(userSecret) % L;
const lpScalar = BigInt(lpSecret) % L;
const userPubSpend = Buffer.from(ed.ExtendedPoint.BASE.multiply(userScalar).toRawBytes()).toString('hex');
const lpPubSpend = Buffer.from(ed.ExtendedPoint.BASE.multiply(lpScalar).toRawBytes()).toString('hex');

// Same view-key derivation as frontend/js/seedManager.js:
// privateView = LE(keccak256(LE(privateSpend))) mod L.
const userSpendLe = le32(userScalar);
const userViewHash = Buffer.from(ethers.keccak256(userSpendLe).slice(2), 'hex');
const userViewScalar = scalarFromLeBytes(userViewHash);
const userPubView = Buffer.from(ed.ExtendedPoint.BASE.multiply(userViewScalar).toRawBytes()).toString('hex');

const expectedAddress = await computeBurnAddress(userPubSpend, userPubView, lpPubSpend);
const got = deriveBurnSharedRecoveryKeys(userSecret, lpSecret);

const expectedSpendLe = le32((userScalar + lpScalar) % L).toString('hex');
const expectedViewLe = le32(userViewScalar).toString('hex');

console.log('shared address:', got.sharedAddress);
console.log('expected      :', expectedAddress);
console.log('spend key LE  :', got.combinedSpendHex);
console.log('view key LE   :', got.userViewKeyLeHex);

if (got.sharedAddress !== expectedAddress) {
  console.error('\n[FAILED] shared address mismatch — sweep keys do not reconstruct the burn lock address');
  process.exit(1);
}
if (got.combinedSpendHex !== expectedSpendLe) {
  console.error('\n[FAILED] combined spend key endianness mismatch');
  process.exit(1);
}
if (got.userViewKeyLeHex !== expectedViewLe) {
  console.error('\n[FAILED] user view key endianness/reduction mismatch');
  process.exit(1);
}

// Sanity: the little-endian spend key must decode back to the exact sum scalar.
const roundTrip = scalarFromLeBytes(Buffer.from(got.combinedSpendHex, 'hex'));
if (roundTrip !== (userScalar + lpScalar) % L) {
  console.error('\n[FAILED] combined spend key does not round-trip');
  process.exit(1);
}

console.log('\n[SUCCESS] burn reversal sweep keys match address construction and Monero LE encoding');
