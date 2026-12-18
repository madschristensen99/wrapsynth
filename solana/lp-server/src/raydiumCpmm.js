// Raydium cp-swap 3d691227: packed PoolState, AmmConfig and Swap accounts.
// Only canonical WSOL / metadata-only wsXMR pools without creator fees.
import { createHash } from 'node:crypto';
import { PublicKey, SYSVAR_CLOCK_PUBKEY, TransactionInstruction } from '@solana/web3.js';
import {
  ExtensionType, getExtensionTypes, getAssociatedTokenAddressSync, NATIVE_MINT,
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackAccount, unpackMint,
} from '@solana/spl-token';
import { globalStatePda, wsxmrMintPda } from '../../client/pdas.js';

const PROGRAMS = {
  devnet: ['DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'],
  'mainnet-beta': ['CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'],
};
const SCALE = 1_000_000n;
const BPS = 10_000n;
const MAX = (1n << 64n) - 1n;
const discriminator = name => createHash('sha256').update(name).digest().subarray(0, 8);
const keyAt = (data, offset) => new PublicKey(data.subarray(offset, offset + 32));
export const ceilDiv = (n, d) => (n + d - 1n) / d;

function requireState(ok, reason) {
  if (!ok) throw new Error(`Raydium: ${reason}`);
}

function decode(info, owner, type, size) {
  requireState(info?.owner.equals(owner) && (!size || info.data.length === size) &&
    info.data.subarray(0, 8).equals(discriminator(`account:${type}`)), `invalid ${type}`);
  return info.data;
}

export async function readCpmm(c) {
  const venue = c.cfg.externalPools.find(p => p.role === 'primary' && p.venue === 'raydium-cpmm');
  const network = PROGRAMS[c.cfg.cluster];
  requireState(venue && network && venue.programId === network[0] &&
    await c.conn.getGenesisHash() === network[1], 'missing or wrong primary program / cluster');
  requireState(c.collateralMint.equals(NATIVE_MINT) && c.wsxmrMint.equals(wsxmrMintPda(c.programId)) &&
    c.globalState.equals(globalStatePda(c.programId)), 'wrong protocol mints or authority');
  const program = new PublicKey(venue.programId);
  const pool = new PublicKey(venue.poolId);
  const derive = (seed, ...keys) => PublicKey.findProgramAddressSync(
    [Buffer.from(seed), ...keys.map(k => k.toBuffer())], program);
  const [authority, bump] = derive('vault_and_lp_mint_auth_seed');
  const [observation] = derive('observation', pool);
  const mints = [NATIVE_MINT, c.wsxmrMint].sort((a, b) => a.toBuffer().compare(b.toBuffer()));
  const vaults = mints.map(m => derive('pool_vault', pool, m)[0]);
  requireState(venue.ammConfig, 'missing ammConfig');
  const config = new PublicKey(venue.ammConfig);
  const expected = { authority, observation, vaultA: vaults[0], vaultB: vaults[1],
    mintA: mints[0], mintB: mints[1], lpMint: derive('pool_lp_mint', pool)[0] };
  for (const [field, value] of Object.entries(expected)) {
    requireState(!venue[field] || venue[field] === value.toBase58(), `manifest ${field} mismatch`);
  }
  const owner = c.payer.publicKey;
  const tokens = mints.map((mint, i) => {
    const tokenProgram = mint.equals(NATIVE_MINT) ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID;
    return { mint, tokenProgram, vault: vaults[i], ata: getAssociatedTokenAddressSync(mint, owner, false, tokenProgram) };
  });
  // Read balances, fee counters and keeper inventory at one bank slot.
  const at = Date.now();
  const { context, value } = await c.conn.getMultipleAccountsInfoAndContext(
    [pool, config, observation, ...mints, ...vaults, ...tokens.map(t => t.ata), SYSVAR_CLOCK_PUBKEY], 'confirmed');
  const chainTime = value[9].data.readBigInt64LE(32);
  requireState(Math.abs(Date.now() - Number(chainTime) * 1000) <= 15_000, 'stale bank clock');
  const state = decode(value[0], program, 'PoolState', 637);
  const fees = decode(value[1], program, 'AmmConfig', 236);
  const oracle = decode(value[2], program, 'ObservationState');
  requireState(keyAt(oracle, 11).equals(pool) && keyAt(state, 296).equals(observation) &&
    keyAt(state, 8).equals(config) && keyAt(state, 136).equals(expected.lpMint) &&
    state[328] === bump, 'pool account mismatch');
  requireState(!(state[329] & 4) && state[390] === 0 &&
    state.readBigUInt64LE(373) <= chainTime, 'disabled, unopened or creator-fee pool');
  const fee = fees.readBigUInt64LE(12);
  requireState(fee < SCALE, 'invalid fee');
  for (const [i, t] of tokens.entries()) {
    const offset = i * 32;
    requireState(keyAt(state, 72 + offset).equals(t.vault) && keyAt(state, 168 + offset).equals(t.mint) &&
      keyAt(state, 232 + offset).equals(t.tokenProgram), 'vault, mint or token program mismatch');
    const mint = unpackMint(t.mint, value[3 + i], t.tokenProgram);
    const native = t.mint.equals(NATIVE_MINT);
    requireState(mint.isInitialized && !mint.freezeAuthority && mint.decimals === (native ? 9 : 8) &&
      state[331 + i] === mint.decimals && (native || mint.mintAuthority?.equals(c.globalState)) &&
      getExtensionTypes(mint.tlvData).every(e => [ExtensionType.MetadataPointer, ExtensionType.TokenMetadata].includes(e)),
    'unsupported mint or extension');
    const vault = unpackAccount(t.vault, value[5 + i], t.tokenProgram);
    requireState(vault.owner.equals(authority) && vault.mint.equals(t.mint) && vault.isInitialized &&
      !vault.isFrozen && !vault.delegate && !vault.closeAuthority, 'invalid vault');
    t.reserve = [341, 357, 397].reduce((n, pos) => n - state.readBigUInt64LE(pos + i * 8), vault.amount);
    requireState(t.reserve > 0n, 'empty reserves');
    const account = unpackAccount(t.ata, value[7 + i], t.tokenProgram);
    requireState(account.mint.equals(t.mint) && account.owner.equals(owner) &&
      account.isInitialized && !account.isFrozen && !account.delegate, 'invalid keeper ATA');
    t.balance = account.amount;
  }
  const [sol, ws] = mints[0].equals(NATIVE_MINT) ? tokens : tokens.reverse();
  return { program, pool, config, observation, authority, owner, sol, ws, fee, at, slot: context.slot };
}

// Fees round up on input; for exact-out both the invariant and fee inversion
// round up. Impact compares the worst permitted fill (including fees) to spot.
export function quote(market, buy, exactOut, amount, slippage = 25n, maxImpact = 150n) {
  const [input, output] = buy ? [market.sol, market.ws] : [market.ws, market.sol];
  const x = input.reserve, y = output.reserve;
  requireState(amount > 0n && amount <= MAX && x > 0n && y > 0n && market.fee >= 0n &&
    market.fee < SCALE && slippage >= 0n && slippage <= 200n && maxImpact > 0n && maxImpact <= 500n,
  'invalid quote parameters');
  let amountIn, amountOut;
  if (exactOut) {
    requireState(amount < y, 'insufficient liquidity');
    amountOut = amount;
    amountIn = ceilDiv(ceilDiv(x * amount, y - amount) * SCALE, SCALE - market.fee);
  } else {
    amountIn = amount;
    const net = amount * (SCALE - market.fee) / SCALE;
    amountOut = net * y / (x + net);
  }
  const maxIn = exactOut ? ceilDiv(amountIn * (BPS + slippage), BPS) : amountIn;
  const minOut = exactOut ? amountOut : amountOut * (BPS - slippage) / BPS;
  requireState(minOut > 0n && maxIn <= MAX && maxIn <= input.balance, 'dust or insufficient inventory');
  requireState(maxIn * y * BPS <= minOut * x * (BPS + maxImpact), 'price impact exceeds limit');
  return { input, output, exactOut, amountIn, amountOut, maxIn, minOut };
}

export function swapIx(m, { input, output, exactOut, maxIn, minOut }) {
  const data = Buffer.alloc(24);
  discriminator(exactOut ? 'global:swap_base_output' : 'global:swap_base_input').copy(data);
  data.writeBigUInt64LE(maxIn, 8);
  data.writeBigUInt64LE(minOut, 16);
  const keys = [m.owner, m.authority, m.config, m.pool, input.ata, output.ata,
    input.vault, output.vault, input.tokenProgram, output.tokenProgram, input.mint, output.mint, m.observation]
    .map((pubkey, i) => ({ pubkey, isSigner: i === 0, isWritable: (i >= 3 && i <= 7) || i === 12 }));
  return new TransactionInstruction({ programId: m.program, keys, data });
}
