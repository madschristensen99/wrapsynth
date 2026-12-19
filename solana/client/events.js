// events.js — canonical lifecycle event decoding for Solana transactions.
// Account state remains authoritative; these events are for indexing,
// monitoring, and cheap reconstruction of transition history.

import { EventParser } from '@coral-xyz/anchor';

export const MINT_EVENT_ACTIONS = Object.freeze({
  1: 'initiated', 2: 'keyProvided', 3: 'ready', 4: 'secretRevealed',
  5: 'finalized', 6: 'cancelled', 7: 'keyCancelled', 8: 'expiredReady',
  9: 'abandoned', 10: 'parkedReclaimed', 11: 'griefingClaimed', 12: 'unclaimedSwept',
});

export const BURN_EVENT_ACTIONS = Object.freeze({
  1: 'requested', 2: 'proposed', 3: 'committed', 4: 'secretRevealed',
  5: 'completed', 6: 'slashed', 7: 'cancelled', 8: 'proposalDeclined',
  9: 'abandoned', 10: 'forceSettled', 11: 'abandonedExpired',
  12: 'marketSettled', 13: 'commitParked', 14: 'slashClaimExpired',
});

const parsers = new WeakMap();
function parserFor(program) {
  if (!parsers.has(program)) parsers.set(program, new EventParser(program.programId, program.coder));
  return parsers.get(program);
}

export function parseProgramEvents(program, logs) {
  const out = [];
  for (const evt of parserFor(program).parseLogs(logs || [], false)) {
    const action = Number(evt.data?.action ?? 0);
    out.push({
      name: evt.name,
      action,
      actionName: evt.name === 'mintLifecycleEvent'
        ? MINT_EVENT_ACTIONS[action] || `unknown:${action}`
        : evt.name === 'burnLifecycleEvent'
          ? BURN_EVENT_ACTIONS[action] || `unknown:${action}`
          : null,
      data: evt.data,
    });
  }
  return out;
}

export async function fetchTransactionEvents(conn, program, signature) {
  const tx = await conn.getTransaction(signature, { maxSupportedTransactionVersion: 0 });
  return parseProgramEvents(program, tx?.meta?.logMessages || []);
}
