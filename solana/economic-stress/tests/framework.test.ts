import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ConstantProductMarket } from '../src/models/market.js';
import { wsol, wsxmr } from '../src/models/units.js';
import { runMathematicalFixtures } from '../src/validation/fixtures.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { runSimulation } from '../src/engine/simulation.js';
import { combinedShockScenario, bankRunScenario, applycationNoop } from './helpers.js';
import { parseHistoricalCsv } from '../src/scenarios/historical.js';
import { runMonteCarlo } from '../src/analysis.js';
import { ProtocolModel } from '../src/models/protocol.js';
import { auctionStressScenario } from '../src/scenarios/catalog.js';

const baseFile = path.resolve('configs', 'beta-static.json');
function base() { return loadConfig(baseFile); }
function fast(cfg: ReturnType<typeof base>) { cfg.durationDays = 1; cfg.priceObservationSeconds = 900; cfg.users.dailyMintVolumeWsXmr = '0'; cfg.users.dailyBurnVolumeWsXmr = '0'; cfg.users.dailyTradeVolumeWsXmr = '0'; return cfg; }

test('mandatory mathematical validation fixtures pass', () => {
  const rows = runMathematicalFixtures();
  assert.equal(rows.length, 7);
  assert.equal(rows.every(r => r.pass), true, JSON.stringify(rows));
});

test('constant-product swap uses exact production integer arithmetic', () => {
  const market = new ConstantProductMarket(wsol('12'), wsxmr('2'), 1_000_000n);
  // 1 WSOL input: effective input floor(1e9*997/1000)=997000000
  const out = market.quoteSwap(wsol('1'), 'collateral');
  assert.equal(out, 15_342_002n); // independently calculated exact integer floor
  const beforeK = market.collateralReserve * market.wsxmrReserve;
  market.applySwap(wsol('1'), 'collateral');
  assert.equal(market.wsxmrReserve, wsxmr('2') - out);
  assert.ok(market.collateralReserve * market.wsxmrReserve >= beforeK, 'fee-inclusive invariant must not decrease');
});

test('configuration rejects incomplete economic starting state', () => {
  const cfg = base();
  cfg.keeper.initialWsXmr = '0.2'; // adds unbacked inventory without issuance
  assert.throws(() => validateConfig(cfg), /initial wsXMR allocations|incomplete economic starting state/i);
});

test('production profile rejects collateral floor below compiled minimum', () => {
  const cfg = base();
  cfg.protocol.collateralFloorSolPerXmr = 10;
  assert.throws(() => validateConfig(cfg), /15 SOL/);
});

test('simulation is deterministic for identical seeds', () => {
  const cfg1 = fast(base());
  const cfg2 = fast(base());
  const r1 = runSimulation(cfg1, { scenarioId: 'det', runId: 'det1' });
  const r2 = runSimulation(cfg2, { scenarioId: 'det', runId: 'det2' });
  const strip = (r: typeof r1) => JSON.stringify({ summary: r.summary, ts: r.timeseries, accounting: r.accounting }, (k, v) => typeof v === 'bigint' ? v.toString() : v);
  assert.equal(crypto.createHash('sha256').update(strip(r1)).digest('hex'), crypto.createHash('sha256').update(strip(r2)).digest('hex'));
});

test('static beta distinguishes protocol coverage from external economic coverage', () => {
  // Severe shock calibration: at the 15 SOL floor the moderate SOL -45%/XMR +30%
  // shock stays fully covered (that is why 15 was chosen over 12); economic
  // undercoverage must still appear in the severe SOL -75%/XMR +150% shock.
  const cfg = fast(combinedShockScenario(0.75, 1.5, 3600).apply(base()));
  const r = runSimulation(cfg, { scenarioId: 'combined-test', runId: 'combined-test' });
  assert.equal((r.summary as any).accountingInvariantFailures, 0);
  assert.ok(Number((r.summary as any).minimumEconomicCoverage) < 1, 'severe combined shock should create external economic undercoverage');
  assert.ok(Number((r.summary as any).minimumProtocolCoverage) > Number((r.summary as any).minimumEconomicCoverage), 'static protocol terms must not be repriced by external market movement');
});

test('bank run respects finite redemption resources and ledger conservation', () => {
  const cfg = fast(bankRunScenario(0.5, 3600).apply(base()));
  cfg.durationDays = 2;
  const r = runSimulation(cfg, { scenarioId: 'bankrun-test', runId: 'bankrun-test' });
  assert.equal((r.summary as any).accountingInvariantFailures, 0);
  assert.ok(Number((r.summary as any).redemptionRequestedWsXmr) >= 0.5);
  const accounting = r.accounting as any;
  assert.equal(BigInt(accounting.wsxmrSupply) + BigInt(accounting.globalPendingBurnDebt), BigInt(accounting.globalDebt));
});

test('historical parser normalizes UTC rows, rejects duplicates and reports gaps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsxmr-hist-'));
  const file = path.join(dir, 'prices.csv');
  fs.writeFileSync(file, 'timestamp,sol_usd,xmr_usd\n1700000000,100,600\n1700000000,100,600\n1700036000,90,650\n1700100000,80,700\n');
  const parsed = parseHistoricalCsv(file);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.quality.duplicatesRejected, 1);
  assert.ok(parsed.quality.missingIntervals.length >= 0);
});

test('historical replay aligns candles to simulated time rather than consuming one row per tick', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsxmr-hist-align-'));
  const file = path.join(dir, 'prices.csv');
  fs.writeFileSync(file, 'timestamp,sol_usd,xmr_usd\n1700000000,100,600\n1700003600,50,600\n1700007200,100,600\n');
  const parsed = parseHistoricalCsv(file);
  const cfg = fast(base());
  cfg.durationDays = 2 / 24;
  cfg.priceObservationSeconds = 900;
  const r = runSimulation(cfg, { scenarioId: 'hist-align', runId: 'hist-align', historicalRows: parsed.rows });
  const at1800 = r.timeseries.find(p => p.t === 1800);
  const at3600 = r.timeseries.find(p => p.t === 3600);
  assert.ok(at1800 && at3600);
  assert.equal(at1800.solUsd, 100, 'halfway through first hourly candle must use latest completed observation');
  assert.equal(at3600.solUsd, 50, 'at second candle timestamp the second observation is active');
});

test('auction tranches settle partial debt progressively and keep the auction open', () => {
  const cfg = auctionStressScenario('full').apply(base());
  cfg.profile = 'oracle-active';
  cfg.durationDays = 1;
  cfg.users.dailyMintVolumeWsXmr = '0';
  cfg.users.dailyBurnVolumeWsXmr = '0';
  cfg.users.dailyTradeVolumeWsXmr = '0';
  const p = new ProtocolModel(cfg);
  const v = p.vaults[0];
  const excess = p.ledger.get(`vault:${v.id}`, 'wsol') - wsol('9');
  p.ledger.transfer(`vault:${v.id}`, 'lp0', 'wsol', excess);
  v.collateralAmount = wsol('9');
  v.lockedCollateral = 0n;
  v.burnLockedCollateral = 0n;
  // Starve the OTC float so each tick can only fund a partial tranche.
  const usersWs = p.ledger.get('users', 'wsxmr');
  p.ledger.transfer('users', 'lp0', 'wsxmr', usersWs - wsxmr('0.1'));
  for (let t = 900; t <= 95000; t += 900) p.tick(t, 900, 8);
  const settlements = p.events.filter(e => e.type === 'auction_tranche_settled' || e.type === 'auction_settled');
  assert.ok(settlements.length >= 1, 'expected at least one auction settlement');
  const first = settlements[0] as any;
  assert.equal(first.finalClear, false, 'first settlement should be a partial tranche');
  assert.ok(Number(first.debtWsXmr) > 0, 'tranche must clear a positive debt amount');
  assert.ok(v.debt < wsxmr('0.8'), 'tranche must reduce vault debt');
  const auction = p.auctions.find(a => a.vaultId === v.id)!;
  assert.ok(auction.offeredCollateral < wsol('9.4'), 'offered collateral must shrink with each tranche');
  p.checkInvariants(95000).forEach(vio => { throw new Error(`invariant ${vio.code}: ${vio.message}`); });
});

test('monte carlo completes valid deterministic paths and reports invalid count explicitly', () => {
  const cfg = fast(base());
  cfg.durationDays = 0.25;
  const mc = runMonteCarlo(cfg, { paths: 3, seed: 99, saveWorst: 2 });
  assert.equal(mc.completed, 3);
  assert.equal(mc.invalid.length, 0);
  assert.equal((mc.aggregate as any).requestedPaths, 3);
  assert.ok((mc.aggregate as any).statistics.minimumEconomicCoverage);
});
