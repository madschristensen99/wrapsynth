// Wallet-free devnet telemetry. No signer or transaction submission path.
import anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackAccount } from '@solana/spl-token';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig, loadIdl } from '../../client/config.js';
import { globalStatePda, marketPoolPda, wsxmrMintPda } from '../../client/pdas.js';
import { referenceXmrSol } from '../../client/referencePrice.js';
import { capitalPlan, economicHealth } from '../src/economicHealth.js';
import { quote, readCpmm } from '../src/raydiumCpmm.js';
import { externalPolicy } from '../src/externalExecution.js';

const cfg = loadConfig();
const idl = loadIdl();
const conn = new Connection(process.env.DEVNET_URL || 'https://api.devnet.solana.com', 'confirmed');
const program = new anchor.Program(idl, { connection: conn });
const interval = Number(process.env.HEALTH_INTERVAL_SECONDS || 0);
if (!Number.isSafeInteger(interval) || (interval !== 0 && interval < 30)) throw new Error('Interval must be 0 or >=30 seconds');
if (cfg.cluster !== 'devnet' || !program.programId.equals(cfg.programId) || !cfg.collateralMint.equals(NATIVE_MINT) ||
    !cfg.globalState.equals(globalStatePda(cfg.programId)) || !cfg.marketPool.equals(marketPoolPda(cfg.programId)) ||
    !cfg.wsxmrMint.equals(wsxmrMintPda(cfg.programId))) throw new Error('Unexpected devnet config or IDL');
if (process.env.PEG_REFERENCE_XMR_USD || process.env.PEG_COLLATERAL_USD) throw new Error('Fixed price overrides not allowed');

async function snapshot() {
  if (await conn.getGenesisHash() !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG') throw new Error('Not devnet');
  const reference = await referenceXmrSol().catch(() => null);
  const price = reference ? BigInt(Math.round(reference.ratio * 1e9)) : null;
  const disc = idl.accounts.find(a => a.name === 'Vault').discriminator;
  const scan = await conn.getProgramAccounts(cfg.programId, {
    withContext: true, dataSlice: { offset: 0, length: 0 },
    filters: [{ memcmp: { offset: 0, bytes: bs58.encode(disc) } }],
  });
  const keys = [SYSVAR_CLOCK_PUBKEY, cfg.globalState, cfg.marketPool, ...scan.value.map(v => v.pubkey)];
  const keeper = process.env.HEALTH_PEG_OWNER && new PublicKey(process.env.HEALTH_PEG_OWNER);
  if (keeper) keys.push(getAssociatedTokenAddressSync(NATIVE_MINT, keeper),
    getAssociatedTokenAddressSync(cfg.wsxmrMint, keeper, false, TOKEN_2022_PROGRAM_ID));
  if (keys.length > 100) throw new Error('Too many accounts for single-slot snapshot');
  const { context, value } = await conn.getMultipleAccountsInfoAndContext(keys, { minContextSlot: scan.context.slot });
  const now = Number(value[0].data.readBigInt64LE(32));
  if (Math.abs(Date.now() - now * 1000) > 30_000) throw new Error('Stale RPC bank clock');
  function decode(index, name) {
    if (!value[index]?.owner.equals(cfg.programId)) throw new Error(`Missing or invalid ${name}`);
    return program.coder.accounts.decode(name, value[index].data);
  }
  const global = decode(1, 'globalState'), pool = decode(2, 'marketPool');
  const vaults = scan.value.map(({ pubkey }, i) => ({ publicKey: pubkey, account: decode(3 + i, 'vault') }));
  const health = economicHealth(global, pool, vaults, now, price);
  if (!price) health.alerts.push('reference_unavailable');
  const limits = externalPolicy(false);
  const largestDebt = health.vaults.reduce((n, v) => v.debt > n ? v.debt : n, 0n);
  let inventory = null;
  if (keeper) {
    const balance = (i, token) => {
      const a = unpackAccount(keys.at(i), value.at(i), token);
      if (!a.owner.equals(keeper) || a.isFrozen || !a.isInitialized) throw new Error('Invalid keeper account');
      return a.amount;
    };
    inventory = { wsol: balance(-2, TOKEN_PROGRAM_ID), ws: balance(-1, TOKEN_2022_PROGRAM_ID) };
    if (inventory.wsol < BigInt(pool.collateralReserve.toString()) ||
        inventory.ws < BigInt(pool.wsxmrReserve.toString())) health.alerts.push('peg_inventory_below_target');
  } else health.alerts.push('peg_inventory_unverified');
  let external = null;
  if (!cfg.externalPools.some(v => v.venue === 'raydium-cpmm' && v.role === 'primary')) {
    health.alerts.push('raydium_not_configured');
  } else if (!process.env.HEALTH_BID_OWNER) {
    health.alerts.push('bid_inventory_unverified');
  } else {
    const m = await readCpmm({ ...cfg, cfg, conn, payer: { publicKey: new PublicKey(process.env.HEALTH_BID_OWNER) } });
    if (keeper?.equals(m.owner)) throw new Error('Peg and bid inventories must be independent');
    external = { slot: m.slot, wsReserve: m.ws.reserve, solReserve: m.sol.reserve, feePpm: m.fee,
      bidderWs: m.ws.balance, bidderWsol: m.sol.balance, largestDebt, tradeCap: limits.cap };
    if (largestDebt > m.ws.balance) {
      try {
        external.maxInput = quote(m, true, true, largestDebt - m.ws.balance, limits.slippage, limits.impact).maxIn;
        if (external.maxInput > limits.cap) health.alerts.push('bid_trade_budget_insufficient');
      } catch (error) {
        external.shortfallReason = error.message;
        health.alerts.push('largest_debt_not_sourceable');
      }
    }
  }
  const plan = price && health.globalCap && health.vaultCap
    ? capitalPlan(health.globalCap, health.vaultCap, price, external?.feePpm, limits.slippage, limits.impact) : null;
  if (plan && !plan.fitsSupply) health.alerts.push('full_vault_sourcing_exceeds_supply');
  return { at: new Date(now * 1000).toISOString(), slot: context.slot, programId: cfg.programId.toBase58(),
    lastPoolUpdate: Number(pool.lastUpdate), totalShares: String(pool.totalShares),
    collateralReserve: String(pool.collateralReserve), wsReserve: String(pool.wsxmrReserve),
    reference, inventory, external, plan, ...health };
}

do {
  try {
    console.log(JSON.stringify(await snapshot(), (_, v) => typeof v === 'bigint' ? String(v) : v));
  } catch (error) {
    console.error(JSON.stringify({ at: new Date().toISOString(), error: error.message, alerts: ['snapshot_failed'] }));
    if (!interval) process.exitCode = 1;
  }
  if (interval) await sleep(interval * 1000);
} while (interval);
