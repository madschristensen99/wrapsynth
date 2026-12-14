import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { makeSecret } from '../../client/secrets.js';

const TEST_SEED = '11'.repeat(32);
process.env.LP_KEYPAIR ||= '/tmp/nonexistent-test-keypair.json';
process.env.LP_SECRET_SEED = TEST_SEED;
const { MintPipeline } = await import('../src/mintPipeline.js');
const { BurnPipeline } = await import('../src/burnPipeline.js');

class MemStore {
  constructor() { this.data = {}; }
  get(id) { return this.data[id]; }
  set(id, patch) { this.data[id] = { ...(this.data[id] || {}), ...patch }; }
}

function userPoint() {
  return Buffer.from(makeSecret().pubKey);
}

function baseClient(onBroadcast) {
  return {
    payer: { publicKey: Keypair.generate().publicKey },
    programId: Keypair.generate().publicKey,
    globalState: Keypair.generate().publicKey,
    marketPool: Keypair.generate().publicKey,
    program: {
      methods: {
        provideLpKey: () => ({ accounts: () => ({}) }),
        proposeHash: () => ({ accounts: () => ({}) }),
      },
    },
    rpcIx: onBroadcast,
  };
}

test('mint persists the deterministic lp secret before provide_lp_key broadcast', async () => {
  const store = new MemStore();
  const id = 'aa'.repeat(32);
  const pda = Keypair.generate().publicKey;
  let sawPersistedBeforeBroadcast = false;
  const client = baseClient(async () => {
    sawPersistedBeforeBroadcast = !!store.get(id)?.lpSecret;
    throw new Error('simulated crash during broadcast');
  });
  const pipe = new MintPipeline({ client, vault: Keypair.generate().publicKey, store, log() {} });
  pipe.minterAllowed = async () => true;
  pipe.mintCoverageGuard = async () => ({ ok: true });
  pipe.awaitDepositAndReady = async () => {};
  pipe.refreshReq = async () => req;
  const pub = userPoint();
  const req = {
    userPublicKey: pub,
    claimCommitment: Buffer.from((await import('@noble/hashes/sha3')).keccak_256(pub)),
    lpPublicSpendKey: Buffer.alloc(32),
    xmrAmount: 1n,
  };
  store.set(id, { depositRestoreHeight: 0 });
  await assert.rejects(pipe.provideKeys(id, pda, req, {}), /simulated crash/);
  assert.equal(sawPersistedBeforeBroadcast, true);
  assert.equal(store.get(id).secretDerivation, 'deterministic-v1');
  const first = store.get(id).lpSecret;

  // Restart with the same seed and already-on-chain keys: no new random secret.
  const pipe2 = new MintPipeline({ client, vault: Keypair.generate().publicKey, store, log() {} });
  pipe2.minterAllowed = async () => true;
  pipe2.mintCoverageGuard = async () => ({ ok: true });
  pipe2.awaitDepositAndReady = async () => {};
  pipe2.refreshReq = async () => req;
  const { computePublicKey } = await import('../../client/secrets.js');
  req.lpPublicSpendKey = computePublicKey(Buffer.from(first.replace(/^0x/, ''), 'hex'));
  await pipe2.provideKeys(id, pda, req, {});
  assert.equal(store.get(id).lpSecret, first);
});

test('burn persists the deterministic lp secret before propose_hash broadcast', async () => {
  const store = new MemStore();
  const id = 'bb'.repeat(32);
  const pda = Keypair.generate().publicKey;
  let sawPersistedBeforeBroadcast = false;
  const client = baseClient(async () => {
    sawPersistedBeforeBroadcast = !!store.get(id)?.lpSecret;
    throw new Error('simulated crash during broadcast');
  });
  const pipe = new BurnPipeline({ client, vault: Keypair.generate().publicKey, store, log() {} });
  pipe.assertPayoutBudget = async () => {};
  const pub = userPoint();
  const req = {
    userPublicKey: pub,
    userViewKey: pub,
    lpPublicSpendKey: Buffer.alloc(32),
    xmrAmount: 1n,
  };
  await assert.rejects(pipe.propose(id, pda, req, {}), /simulated crash/);
  assert.equal(sawPersistedBeforeBroadcast, true);
  assert.equal(store.get(id).secretDerivation, 'deterministic-v1');
});
