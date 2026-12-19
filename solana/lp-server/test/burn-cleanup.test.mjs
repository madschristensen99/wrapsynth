// Burn lifecycle timing: cleanup cranks, the requester's choice window, and no
// payouts that can no longer be confirmed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapsynth-cleanup-'));
process.env.LP_KEYPAIR = path.join(dir, 'unused.json');
const { burnCleanupDue } = await import('../src/cranks.js');
const { BurnPipeline } = await import('../src/burnPipeline.js');
const { JsonStore } = await import('../src/store.js');

const D = 1_000_000, DAY = 86_400;
const req = (o = {}) => ({ deadline: BigInt(D), revealedSecret: Array(32).fill(0), auctionSlashClaim: 0n, ...o });
assert.equal(burnCleanupDue('requested', req(), D + DAY - 1), null);
assert.equal(burnCleanupDue('requested', req(), D + DAY), 'abortBurn');
assert.equal(burnCleanupDue('committed', req(), D + 600 + DAY - 1), null);
assert.equal(burnCleanupDue('committed', req(), D + 600 + DAY), 'parkExpiredCommit');
assert.equal(burnCleanupDue('committed', req({ revealedSecret: Array(32).fill(1) }), D + 9 * DAY), null);
assert.equal(burnCleanupDue('slashed', req({ auctionSlashClaim: 5n }), D + 180 * DAY + 899), null);
assert.equal(burnCleanupDue('slashed', req({ auctionSlashClaim: 5n }), D + 180 * DAY + 900), 'expireSlashClaim');
assert.equal(burnCleanupDue('slashed', req(), D + 999 * DAY), null);

async function run(secondsToDeadline, entry) {
  const sent = [];
  let payouts = 0;
  const client = {
    payer: { publicKey: 'lp' }, globalState: 'g',
    rpcIx: async (i) => sent.push(i.kind),
    program: { methods: { abandonProposedBurn: () => ({ accounts: () => ({ kind: 'abandon' }) }) } },
  };
  const store = new JsonStore(path.join(dir, `${Math.random()}.json`));
  if (entry) store.set('id', entry);
  const p = new BurnPipeline({ client, vault: 'v', store, log: () => {} });
  p.ensurePayout = async () => { payouts += 1; return true; };
  await p.proposed('id', 'pda', {}, { deadline: Math.floor(Date.now() / 1000) + secondsToDeadline });
  return { payouts, sent };
}
assert.deepEqual(await run(7000), { payouts: 1, sent: [] }, 'fresh proposal is paid');
assert.deepEqual(await run(600), { payouts: 0, sent: [] }, 'too late to confirm: do not pay');
assert.deepEqual(await run(-60), { payouts: 0, sent: [] }, 'inside the choice window: neither pay nor abandon');
assert.deepEqual(await run(-60, { payoutState: 'relayed' }), { payouts: 1, sent: [] }, 'bookkeeping for a relayed payout continues');
assert.deepEqual(await run(-DAY - 60), { payouts: 0, sent: ['abandon'] }, 'abandon once the window closes');
console.log('burn-cleanup-ok');
