import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { validateExternalPools, externalPoolsRoundTrip } from '../../client/externalPools.js';

const k = () => Keypair.generate().publicKey.toBase58();

test('externalPools config round-trips valid venues', () => {
  const raydium = {
    venue: 'raydium-cpmm', programId: k(), poolId: k(), ammConfig: k(),
    lpMint: k(), vaultA: k(), vaultB: k(), observation: k(), mintA: k(), mintB: k(), role: 'primary',
  };
  const pumpswap = { venue: 'pumpswap', programId: k(), poolId: k(), role: 'secondary' };
  const cfg = { externalPools: [raydium, pumpswap], other: true };
  const round = externalPoolsRoundTrip(cfg);
  assert.deepEqual(round.externalPools, [raydium, pumpswap]);
  assert.deepEqual(validateExternalPools(round.externalPools), [raydium, pumpswap]);
});

test('externalPools rejects unknown venues and malformed keys', () => {
  assert.throws(() => validateExternalPools([{ venue: 'orca', programId: k(), poolId: k() }]), /unknown venue/);
  assert.throws(() => validateExternalPools([{ venue: 'raydium-cpmm', programId: 'bad', poolId: k() }]), /not a valid Solana public key/);
});

test('externalPools rejects duplicate primary venues and accepts an empty pre-launch list', () => {
  assert.deepEqual(validateExternalPools(undefined), []);
  assert.deepEqual(validateExternalPools([]), []);
  const a = { venue: 'raydium-cpmm', programId: k(), poolId: k(), role: 'primary' };
  const b = { venue: 'pumpswap', programId: k(), poolId: k(), role: 'primary' };
  assert.throws(() => validateExternalPools([a, b]), /more than one primary/);
});
