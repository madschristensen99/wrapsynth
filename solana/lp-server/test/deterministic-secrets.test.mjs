import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { ED25519_L, computeCommitment, computePublicKey } from '../../client/secrets.js';
import {
  MINT_SECRET_DOMAIN,
  BURN_SECRET_DOMAIN,
  SECRET_DERIVATION,
  deriveMintLpSecret,
  deriveBurnLpSecret,
  leBigIntExact,
  validateDeterministicStore,
} from '../src/deterministicSecrets.js';

const seed = Buffer.alloc(32, 7);
const programId = Keypair.generate().publicKey;
const requestPda = Keypair.generate().publicKey;

test('deterministic LP secrets are stable, canonical, and domain-separated', () => {
  const a = deriveMintLpSecret({ seed, programId, requestPda });
  const b = deriveMintLpSecret({ seed, programId, requestPda });
  const burn = deriveBurnLpSecret({ seed, programId, requestPda });
  assert.deepEqual(a, b, 'same inputs must rederive the same mint secret');
  assert.notDeepEqual(a, burn, 'mint and burn domains must differ');
  assert.equal(a.length, 32);
  assert.ok(leBigIntExact(a) < ED25519_L, 'encoded scalar must already be canonical');
  assert.equal(computePublicKey(a).length, 32);
  assert.equal(computeCommitment(a).length, 32);
});

test('program id and request pda are binding inputs', () => {
  const base = deriveMintLpSecret({ seed, programId, requestPda });
  const otherProgram = deriveMintLpSecret({ seed, programId: Keypair.generate().publicKey, requestPda });
  const otherPda = deriveMintLpSecret({ seed, programId, requestPda: Keypair.generate().publicKey });
  assert.notDeepEqual(base, otherProgram);
  assert.notDeepEqual(base, otherPda);
});

test('deterministic store validator detects matching and wrong-seed ledgers', () => {
  const secret = deriveMintLpSecret({ seed, programId, requestPda });
  const data = {
    abc: {
      secretDerivation: SECRET_DERIVATION,
      pda: requestPda.toBase58(),
      lpSecret: '0x' + secret.toString('hex'),
    },
  };
  assert.deepEqual(validateDeterministicStore({ seed, data, domain: MINT_SECRET_DOMAIN, programId }), []);
  const wrongSeed = Buffer.alloc(32, 8);
  assert.deepEqual(validateDeterministicStore({ seed: wrongSeed, data, domain: MINT_SECRET_DOMAIN, programId }), ['abc']);
  assert.deepEqual(validateDeterministicStore({ seed, data, domain: BURN_SECRET_DOMAIN, programId }), ['abc']);
});
