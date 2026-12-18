import test from 'node:test';
import assert from 'node:assert/strict';
process.env.LP_KEYPAIR ||= '/tmp/nonexistent-test-keypair.json';
const { mintCancelDue } = await import('../src/cranks.js');
const { mainnetStartupProblems } = await import('../src/startupGate.js');

test('ready mints are not cancelled inside READY_CANCEL_GRACE_SECONDS', () => {
  const timeout = 1_000;
  assert.equal(mintCancelDue('ready', timeout, timeout, 900), false);
  assert.equal(mintCancelDue('ready', timeout, timeout + 899, 900), false);
  assert.equal(mintCancelDue('ready', timeout, timeout + 900, 900), true);
});

test('pending/keyProvided/secretRevealed retain immediate timeout cancellation', () => {
  for (const status of ['pending', 'keyProvided', 'secretRevealed']) {
    assert.equal(mintCancelDue(status, 1_000, 999, 900), false, status);
    assert.equal(mintCancelDue(status, 1_000, 1_000, 900), true, status);
  }
});

function safeEnv() {
  return {
    MONERO_WALLET_RPC_URL: 'http://127.0.0.1:18083/json_rpc',
    MONERO_NETWORK: 'mainnet',
    LP_STORE_KEY: 'a'.repeat(64),
    LP_SECRET_SEED: 'b'.repeat(64),
    LP_KEY_UNWHITELISTED_MINTS: '1',
  };
}

test('mainnet startup gate accepts a fully configured safe LP', () => {
  assert.deepEqual(mainnetStartupProblems({
    cluster: 'mainnet-beta',
    env: safeEnv(),
    cfg: { lpMoneroAddress: '4'.repeat(95), depositMinConfirmations: 20 },
  }), []);
});

test('mainnet startup gate refuses bypasses, missing keys/seed, and shallow confirmations', () => {
  const problems = mainnetStartupProblems({
    cluster: 'mainnet-beta',
    env: { ...safeEnv(), SKIP_DEPOSIT_VERIFICATION: '1', LP_SECRET_SEED: '', LP_STORE_KEY: '' },
    cfg: { lpMoneroAddress: null, depositMinConfirmations: 10 },
  });
  assert.ok(problems.some((p) => p.includes('SKIP_DEPOSIT_VERIFICATION')));
  assert.ok(problems.some((p) => p.includes('LP_STORE_KEY')));
  assert.ok(problems.some((p) => p.includes('LP_SECRET_SEED')));
  assert.ok(problems.some((p) => p.includes('LP_MONERO_ADDRESS')));
  assert.ok(problems.some((p) => p.includes('at least 20')));
});

test('mainnet startup gate is inert for non-mainnet clusters', () => {
  assert.deepEqual(mainnetStartupProblems({ cluster: 'devnet', env: {}, cfg: {} }), []);
});

test('mainnet startup gate requires an explicit mint-serving policy', () => {
  const env = safeEnv();
  delete env.LP_KEY_UNWHITELISTED_MINTS;
  const problems = mainnetStartupProblems({
    cluster: 'mainnet-beta', env,
    cfg: { lpMoneroAddress: '4'.repeat(95), depositMinConfirmations: 20 },
  });
  assert.ok(problems.some((p) => p.includes('LP_KEY_UNWHITELISTED_MINTS')));
  for (const explicit of ['0', '1']) {
    assert.deepEqual(mainnetStartupProblems({
      cluster: 'mainnet-beta', env: { ...safeEnv(), LP_KEY_UNWHITELISTED_MINTS: explicit },
      cfg: { lpMoneroAddress: '4'.repeat(95), depositMinConfirmations: 20 },
    }), [], `explicit ${explicit} must pass`);
  }
});
