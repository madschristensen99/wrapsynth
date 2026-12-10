// H1 regression: a committed burn whose payout was never relayed must re-enter
// the idempotent payout machine instead of waiting immutably for the slash.
// Once wallet liquidity returns, the same committed path must build, relay,
// prove and only then reveal/settle.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const calls = [];
const transferCalls = [];
const walletState = { unlocked: '0' };
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    const rpc = JSON.parse(body);
    calls.push(rpc.method);
    let result = {};
    if (rpc.method === 'get_height') result = { height: 2_000_000 };
    else if (rpc.method === 'get_transfers') result = { out: [], pending: [], pool: [] };
    else if (rpc.method === 'get_balance') result = { balance: walletState.unlocked, unlocked_balance: walletState.unlocked };
    else if (rpc.method === 'transfer') {
      transferCalls.push(rpc.params);
      result = { tx_hash: 'ab'.repeat(32), tx_key: 'cd'.repeat(32), tx_metadata: 'deadbeef', fee: '1000' };
    } else if (rpc.method === 'relay_tx') result = {};
    else if (rpc.method === 'check_tx_key') result = { received: '10000', confirmations: 1, in_pool: false };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapsynth-burn-h1-'));
process.env.LP_KEYPAIR = path.join(dir, 'unused-keypair.json');
process.env.MONERO_WALLET_RPC_URL = `http://127.0.0.1:${server.address().port}`;
process.env.MONERO_WALLET_PASSWORD = 'test-password';
process.env.MONERO_DAEMON_URLS = `http://127.0.0.1:${server.address().port}`;

const { JsonStore } = await import('../src/store.js');
const { BurnPipeline } = await import('../src/burnPipeline.js');

const idBytes = Array(32).fill(7);
const id = Buffer.from(idBytes).toString('hex');
const now = Math.floor(Date.now() / 1000);
const req = {
  status: { committed: {} },
  requestId: idBytes,
  wsxmrAmount: 1n,
  xmrAmount: 10_000n,
  user: { toBase58: () => 'user' },
  userPublicKey: Array.from(Buffer.from('5866666666666666666666666666666666666666666666666666666666666666', 'hex')),
  userViewKey: Array.from(Buffer.from('5866666666666666666666666666666666666666666666666666666666666666', 'hex')),
  deadline: BigInt(now + 3600),
  userSecret: Array(32).fill(0),
};
const store = new JsonStore(path.join(dir, 'burn-secrets.json'));
store.set(id, {
  lpSecret: '0x' + '11'.repeat(32),
  sharedAddress: 'dest',
  xmrAmount: '10000',
});
const rpcCalls = [];
const settleBuilder = {
  preInstructions() { return this; },
  accounts(args) { return { kind: 'settleBurn', args }; },
};
const client = {
  payer: { publicKey: 'lp' },
  fetchRetry: (fn) => fn(),
  rpcIx: async (ix) => { rpcCalls.push(ix.kind || 'unknown'); },
  globalState: 'global-state',
  pendingReturns: () => 'pending-returns',
  collateralAccounts: () => ({}),
  program: {
    account: { burnRequest: { fetch: async () => req } },
    methods: {
      revealBurnSecret: (secret) => ({ accounts: (args) => ({ kind: 'revealBurnSecret', args, secret }) }),
      settleBurn: () => settleBuilder,
    },
  },
};
const pipeline = new BurnPipeline({
  client,
  vault: 'vault',
  store,
  log: () => {},
});
const meta = {
  deadline: now + 3600,
  sharedAddress: 'dest',
};

await pipeline.finalize(id, 'pda', req, meta);
assert.ok(calls.includes('get_transfers'), 'committed path must scan for an existing payout');
assert.ok(calls.includes('get_balance'), 'committed path must attempt payout construction/budgeting');
assert.equal(store.get(id).payoutMissing, true, 'failed recovery remains explicitly marked for alerting');
assert.equal(transferCalls.length, 0, 'zero unlocked balance must not build a payment');
assert.deepEqual(rpcCalls, [], 'unpaid committed burn must not reveal');

// Recovery is not merely a log line: when unlocked liquidity returns, the next
// committed tick constructs exactly one do-not-relay payment, relays that same
// metadata, proves it with the tx key, then performs the split reveal/settle.
walletState.unlocked = '1000000000000';
await pipeline.finalize(id, 'pda', req, meta);
assert.equal(transferCalls.length, 1, 'committed retry must construct the missing payout');
assert.equal(transferCalls[0].do_not_relay, true);
assert.equal(String(transferCalls[0].destinations[0].amount), '10000');
assert.ok(calls.includes('relay_tx'), 'constructed payout must be relayed');
assert.ok(calls.includes('check_tx_key'), 'secret reveal must require tx-key payment proof');
assert.deepEqual(rpcCalls, ['revealBurnSecret', 'settleBurn']);
assert.equal(store.get(id).payoutState, 'relayed');
assert.equal(store.get(id).payoutMissing, false);

// M5 regression: pre-proposal admission control must reserve every in-flight
// payout plus a fee buffer against unlocked wallet balance. An obligation that
// would consume the whole wallet is rejected before propose_hash; a small one
// is admitted.
const reservationId = 'ef'.repeat(32);
pipeline.payoutReservations.set(reservationId, 1_000_000_000_000n);
await assert.rejects(
  () => pipeline.assertPayoutBudget(reservationId),
  /insufficient unlocked XMR for burn obligations/,
);
pipeline.releasePayoutReservation(reservationId);
pipeline.payoutReservations.set(reservationId, 10_000n);
await pipeline.assertPayoutBudget(reservationId);
pipeline.releasePayoutReservation(reservationId);

server.close();
console.log('burn-committed-payout-recovery-ok');
