// CI lint: the public Solana manifest must never carry keyed/operator RPC URLs,
// and a mainnet manifest must never contain devnet endpoints.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const manifest = JSON.parse(fs.readFileSync(new URL('./deployment.solana.json', import.meta.url), 'utf8'));
const urls = [manifest.rpc, manifest.gpaRpc, ...(manifest.rpcFallbacks || []), ...(manifest.gpaRpcFallbacks || [])].filter(Boolean);
for (const raw of urls) {
  const u = new URL(raw);
  const hay = `${u.hostname}${u.pathname}${u.search}`;
  assert.equal(!!u.username || !!u.password, false, `credentialed RPC URL leaked: ${raw}`);
  assert.equal(/api[-_]?key|token=|access[-_]?key|secret|auth=/i.test(hay), false, `keyed RPC URL leaked: ${raw}`);
  assert.equal(/alchemy\.com\/v2\/[A-Za-z0-9_-]{12,}/i.test(hay), false, `Alchemy key leaked: ${raw}`);
  assert.equal(/quicknode\.pro\/[A-Za-z0-9_-]{12,}/i.test(hay), false, `QuickNode token leaked: ${raw}`);
}
if (manifest.cluster === 'mainnet-beta' || manifest.cluster === 'mainnet') {
  assert.equal(urls.some((u) => /devnet/i.test(u)), false, 'mainnet manifest contains a devnet endpoint');
}
if (manifest.cluster === 'devnet') {
  assert.equal(urls.some((u) => /mainnet-beta\.solana\.com|api\.mainnet/i.test(u)), false, 'devnet manifest contains a mainnet endpoint');
}
console.log('manifest-lint-ok');
