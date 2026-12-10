// Mock wallet-rpc regression coverage for idempotent burn payouts.
import assert from 'node:assert/strict';
import http from 'node:http';

const calls = [];
let relayFailures = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    const rpc = JSON.parse(body);
    calls.push({ method: rpc.method, params: rpc.params });
    let result = {};
    if (rpc.method === 'get_balance') result = { balance: '1000000', unlocked_balance: '1000000' };
    else if (rpc.method === 'transfer') {
      assert.equal(rpc.params.do_not_relay, true, 'payout construction must never broadcast inside transfer');
      assert.equal(rpc.params.get_tx_metadata, true);
      result = { tx_hash: 'a'.repeat(64), tx_key: 'b'.repeat(64), tx_metadata: 'deadbeef', fee: 123 };
    } else if (rpc.method === 'relay_tx') {
      assert.equal(rpc.params.hex, 'deadbeef');
      if (relayFailures-- > 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -1, message: 'simulated relay timeout' } }));
        return;
      }
      result = { tx_hash: 'a'.repeat(64) };
    } else if (rpc.method === 'get_transfers') {
      result = {
        out: [{ txid: 'a'.repeat(64), amount: 5000, fee: 123, height: 100, destinations: [{ address: 'dest', amount: 5000 }] }],
        pending: [], pool: [],
      };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
process.env.MONERO_WALLET_RPC_URL = `http://127.0.0.1:${server.address().port}`;
const wallet = await import('../moneroWallet.js');

const built = await wallet.buildPayout({ destination: 'dest', amountAtomic: 5000n });
assert.equal(built.txHash, 'a'.repeat(64));
assert.equal(built.txMetadata, 'deadbeef');
relayFailures = 1;
await assert.rejects(() => wallet.relayPayout(built.txMetadata), /simulated relay timeout/);
await wallet.relayPayout(built.txMetadata); // safe repeat: same metadata/tx, not a new payment
const matches = await wallet.findOutgoingTransfersTo('dest', 5000n, 90);
assert.equal(matches.length, 1);
assert.equal(matches[0].txid, built.txHash);
assert.equal(calls.filter((c) => c.method === 'transfer').length, 1, 'exactly one locally built payment');
assert.equal(calls.filter((c) => c.method === 'relay_tx').length, 2, 'relay retry uses identical metadata');
server.close();
console.log('payout-rpc-idempotence-ok');
