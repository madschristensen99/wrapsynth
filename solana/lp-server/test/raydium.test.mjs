import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PublicKey, Keypair } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { BorshInstructionCoder } from '@coral-xyz/anchor';
import { wsxmrMintPda, globalStatePda } from '../../client/pdas.js';
import { readCpmm, quote, swapIx } from '../src/raydiumCpmm.js';
import { checkJournal, executeExternal, externalPolicy, pegTrade, sourceBid } from '../src/externalExecution.js';

const key = () => Keypair.generate().publicKey;
const idl = JSON.parse(fs.readFileSync(new URL('../../frontend/idl.json', import.meta.url)));
const policy = externalPolicy(false, {});

function fixture() {
  const programId = new PublicKey(idl.address);
  const globalState = globalStatePda(programId);
  const wsxmrMint = wsxmrMintPda(programId);
  const payer = Keypair.generate();
  const cp = new PublicKey('DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb');
  const pool = key(), config = key();
  const derive = (seed, ...keys) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys.map(k => k.toBuffer())], cp);
  const [authority, bump] = derive('vault_and_lp_mint_auth_seed');
  const account = (type, size) => {
    const data = Buffer.alloc(size);
    createHash('sha256').update(`account:${type}`).digest().copy(data, 0, 0, 8);
    return { data, owner: cp };
  };
  const state = account('PoolState', 637);
  const fees = account('AmmConfig', 236);
  const obs = account('ObservationState', 4075);
  const clock = { data: Buffer.alloc(40) };
  clock.data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)), 32);
  pool.toBuffer().copy(obs.data, 11);
  fees.data.writeBigUInt64LE(2500n, 12);
  const value = [state, fees, obs];
  const mints = [wsxmrMint, NATIVE_MINT].sort((a, b) => a.toBuffer().compare(b.toBuffer()));
  const programs = mints.map(m => m.equals(NATIVE_MINT) ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID);
  const fields = [config, key(), ...mints.map(m => derive('pool_vault', pool, m)[0]),
    derive('pool_lp_mint', pool)[0], ...mints, ...programs, derive('observation', pool)[0]];
  fields.forEach((k, i) => k.toBuffer().copy(state.data, 8 + 32 * i));
  state.data[328] = bump;
  mints.forEach((mint, i) => {
    const native = mint.equals(NATIVE_MINT);
    const owner = programs[i];
    const data = Buffer.alloc(82);
    if (!native) {
      data.writeUInt32LE(1);
      globalState.toBuffer().copy(data, 4);
    }
    data[44] = state.data[331 + i] = native ? 9 : 8;
    data[45] = 1;
    value[3 + i] = { data, owner };
    const token = (who, amount) => {
      const data = Buffer.alloc(165);
      mint.toBuffer().copy(data);
      who.toBuffer().copy(data, 32);
      data.writeBigUInt64LE(amount, 64);
      data[108] = 1;
      return { data, owner };
    };
    state.data.writeBigUInt64LE(500n, 341 + i * 8);
    value[5 + i] = token(authority, (native ? 60_000_000_000n : 1_000_000_000n) + 500n);
    value[7 + i] = token(payer.publicKey, native ? 2_000_000_000n : 0n);
  });
  value[9] = clock;
  const venue = { role: 'primary', venue: 'raydium-cpmm', programId: cp.toBase58(),
    poolId: pool.toBase58(), ammConfig: config.toBase58() };
  const conn = {
    getGenesisHash: async () => 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 42 }, value }),
    getLatestBlockhash: async () => ({ blockhash: key().toBase58() }),
    getFeeForMessage: async () => ({ value: 5800 }),
  };
  return { conn, payer, globalState, programId, wsxmrMint, collateralMint: NATIVE_MINT,
    cfg: { cluster: 'devnet', externalPools: [venue] }, state, value };
}

test('rejects unsupported venues, disabled swaps, mismatched vaults and stale bank snapshots', async () => {
  for (const change of [
    c => { c.cfg.externalPools[0].programId = key().toBase58(); },
    c => { c.state.data[329] = 4; },
    c => { c.state.data[390] = 1; },
    c => { c.value[5].data.fill(0, 32, 64); },
    c => { c.value[9].data.fill(0); },
    c => { c.value[3].data[44] = 2; },
  ]) {
    const c = fixture();
    change(c);
    await assert.rejects(readCpmm(c), /Raydium/);
  }
});

test('exact-output rounds up to the smallest sufficient input; caps impact and inventory', async () => {
  const m = await readCpmm(fixture());
  assert.equal(m.sol.reserve, 60_000_000_000n);
  const q = quote(m, true, true, 1_000_000n);
  assert.ok(quote(m, true, false, q.amountIn).amountOut >= q.amountOut);
  assert.ok(quote(m, true, false, q.amountIn - 1n).amountOut < q.amountOut);
  const ix = swapIx(m, q);
  assert.deepEqual([...ix.data.subarray(0, 8)], [55, 217, 98, 86, 163, 74, 180, 173]);
  assert.equal(ix.data.readBigUInt64LE(8), q.maxIn);
  assert.equal(ix.data.readBigUInt64LE(16), 1_000_000n);
  assert.ok(ix.keys[9].pubkey.equals(TOKEN_2022_PROGRAM_ID));
  assert.throws(() => quote(m, true, true, m.ws.reserve), /liquidity/);
  assert.throws(() => quote(m, true, true, 20_000_000n), /impact/);
  assert.throws(() => quote(m, false, false, 1000n), /inventory/);
});

function bid(c, m) {
  const accounts = { bidder: m.owner, collateral_mint: m.sol.mint, bidder_collateral_ata: m.sol.ata,
    wsxmr_mint: m.ws.mint, bidder_wsxmr_ata: m.ws.ata, collateral_token_program: TOKEN_PROGRAM_ID,
    token_program: TOKEN_2022_PROGRAM_ID, global_state: c.globalState };
  return {
    programId: c.programId, data: new BorshInstructionCoder(idl).encode('bid', {}),
    keys: idl.instructions.find(i => i.name === 'bid').accounts.map(a => ({
      pubkey: accounts[a.name] || key(), isSigner: !!a.signer, isWritable: !!a.writable,
    })),
  };
}

test('zero-inventory atomic bid fits one packet, simulates unsigned and fails closed', async () => {
  const c = fixture(), m = await readCpmm(c);
  const plan = sourceBid(m, 1_000_000n, 80_000_000n, 6_000_000_000n, 100n, policy, bid(c, m));
  assert.equal(plan.q.minOut, 1_000_000n);
  assert.ok(plan.instructions[2].data.readBigUInt64LE(1) > m.sol.balance);
  c.conn.simulateTransaction = async tx => {
    assert.ok(tx.serialize().length <= 1232);
    assert.ok(tx.signatures[0].every(byte => byte === 0));
    const programs = tx.message.compiledInstructions.map(ix => tx.message.staticAccountKeys[ix.programIdIndex]);
    assert.deepEqual(programs.slice(-3), [m.program, c.programId, TOKEN_PROGRAM_ID]);
    return { value: { err: null } };
  };
  await executeExternal(c, m, plan, policy);
  await assert.rejects(executeExternal(c, { ...m, at: Date.now() - 11000 }, plan, policy), /Expired/);
  c.conn.simulateTransaction = async () => ({ value: { err: 'auction closed' } });
  await assert.rejects(executeExternal(c, m, plan, policy), /simulation failed/);
  m.ws.balance = 500_000n;
  assert.equal(sourceBid(m, 1_000_000n, 80_000_000n, 6_000_000_000n, 100n, policy, bid(c, m)).q.minOut, 500_000n);
  assert.throws(() => sourceBid(m, 1_000_000n, 59_000_000n, 6_000_000_000n, 100n, policy, bid(c, m)), /margin/);
});

test('peg trades both directions only at profitable worst-case execution prices', async () => {
  const m = await readCpmm(fixture());
  m.ws.balance = 50_000_000n;
  const trade = target => pegTrade(m, target, 30n, 25n, policy);
  assert.equal(trade(6_000_000_000n), null);
  assert.equal(trade(6_020_000_000n), null);
  assert.equal(trade(6_500_000_000n).q.input, m.sol);
  assert.equal(trade(5_500_000_000n).q.input, m.ws);
});

test('unknown prior signature, missing limits and rolling exposure block live execution', async t => {
  assert.throws(() => externalPolicy(true, {}), /risk limits/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmm-test-'));
  const journal = path.join(dir, 'trades.jsonl');
  const limits = externalPolicy(true, { RAYDIUM_JOURNAL: journal,
    RAYDIUM_MAX_TRADE_LAMPORTS: '100', RAYDIUM_DAILY_LAMPORTS: '150' });
  fs.writeFileSync(journal, JSON.stringify({ owner: 'keeper', at: Date.now() - 61000, signature: 'prior', notional: '80' }) + '\n');
  t.after(() => { fs.unlinkSync(journal); fs.rmdirSync(dir); });
  const conn = { getSignatureStatuses: async () => ({ value: [null] }) };
  await assert.rejects(checkJournal(conn, limits, 'keeper', 80n), /budget/);
  await assert.rejects(checkJournal(conn, limits, 'keeper', 50n), /Reconcile/);
});

test('mock broadcast timeout leaves the signature durable and cannot trigger an immediate second send', async t => {
  const c = fixture(), m = await readCpmm(c);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmm-send-test-'));
  const journal = path.join(dir, 'trades.jsonl');
  fs.writeFileSync(journal, '');
  t.after(() => { fs.unlinkSync(journal); fs.rmdirSync(dir); });
  const limits = externalPolicy(true, { RAYDIUM_JOURNAL: journal,
    RAYDIUM_MAX_TRADE_LAMPORTS: '100000000', RAYDIUM_DAILY_LAMPORTS: '300000000' });
  const plan = pegTrade(m, 6_500_000_000n, 30n, 25n, limits);
  let sends = 0;
  c.conn.simulateTransaction = async () => ({ value: { err: null } });
  c.conn.sendRawTransaction = async () => {
    sends++;
    assert.ok(JSON.parse(fs.readFileSync(journal, 'utf8')).signature);
    throw new Error('mock timeout');
  };
  await assert.rejects(executeExternal(c, m, plan, limits), /mock timeout/);
  await assert.rejects(executeExternal(c, m, plan, limits), /cooldown/);
  assert.equal(sends, 1);
});
