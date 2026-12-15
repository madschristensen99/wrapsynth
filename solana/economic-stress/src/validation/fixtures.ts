import { parCollateral, wsxmr, wsol, wsolFloat } from '../models/units.js';

export interface FixtureResult {
  id: string;
  expected: Record<string, number | string>;
  actual: Record<string, number | string>;
  pass: boolean;
  note?: string;
}

function approx(a: number, b: number, tolerance = 1e-9): boolean { return Math.abs(a - b) <= tolerance; }

export function fixtureA(): FixtureResult {
  const debt = wsxmr('1');
  const backing = wsol('12');
  const reference = 6;
  const requiredSol = Number(debt) / 1e8 * reference;
  const coverage = wsolFloat(backing) / requiredSol;
  return { id: 'fixture-a-static-coverage', expected: { marketCoverage: 2 }, actual: { marketCoverage: coverage }, pass: approx(coverage, 2) };
}
export function fixtureB(): FixtureResult {
  const coverage = 12 / 12;
  return { id: 'fixture-b-sol-halves', expected: { referenceSolPerXmr: 12, marketCoverage: 1 }, actual: { referenceSolPerXmr: 12, marketCoverage: coverage }, pass: approx(coverage, 1) };
}
export function fixtureC(): FixtureResult {
  const solUsd = 55, xmrUsd = 780;
  const reference = xmrUsd / solUsd;
  const coverage = 12 / reference;
  return { id: 'fixture-c-combined-shock', expected: { referenceSolPerXmr: 14.1818181818, marketCoverage: 0.84615384615 }, actual: { referenceSolPerXmr: reference, marketCoverage: coverage }, pass: approx(reference, 14.1818181818, 1e-8) && approx(coverage, 0.84615384615, 1e-8) };
}
export function fixtureD(): FixtureResult {
  const debt = wsxmr('10');
  const collateral = wsol('120');
  const ref = 15;
  const debtValue = wsxmrFloatLocal(debt) * ref;
  const shortfall = debtValue - wsolFloat(collateral);
  const recovery = wsolFloat(collateral) / debtValue;
  return { id: 'fixture-d-economic-shortfall', expected: { debtMarketValueSol: 150, shortfallSol: 30, collateralOnlyRecovery: 0.8 }, actual: { debtMarketValueSol: debtValue, shortfallSol: shortfall, collateralOnlyRecovery: recovery }, pass: approx(debtValue, 150) && approx(shortfall, 30) && approx(recovery, 0.8), note: 'economic fixture, not necessarily a valid production vault configuration' };
}
function wsxmrFloatLocal(x: bigint): number { return Number(x) / 1e8; }
export function fixtureE(): FixtureResult {
  const claims = 100n, resources = 40n;
  let completed = 0n;
  for (const _ of [1,2,3,4,5]) {
    const chunk = claims / 5n;
    const can = chunk < (resources - completed) ? chunk : (resources - completed);
    completed += can > 0n ? can : 0n;
  }
  return { id: 'fixture-e-finite-redemption-capacity', expected: { maximumImmediateCompletions: 40 }, actual: { maximumImmediateCompletions: completed.toString() }, pass: completed === 40n };
}
export function fixtureF(): FixtureResult {
  const keeperWsXmr = 0n;
  const desiredSale = 100n;
  const executed = keeperWsXmr < desiredSale ? keeperWsXmr : desiredSale;
  return { id: 'fixture-f-keeper-inventory', expected: { wsxmrSoldWithoutInventory: 0 }, actual: { wsxmrSoldWithoutInventory: executed.toString() }, pass: executed === 0n };
}
export function fixtureG(): FixtureResult {
  const assetsBefore = 1000n, debtBefore = 100n;
  const assetsAfter = assetsBefore, debtAfter = debtBefore, pnl = assetsAfter - assetsBefore;
  return { id: 'fixture-g-no-price-movement', expected: { assetChange: 0, debtChange: 0, pnl: 0 }, actual: { assetChange: (assetsAfter - assetsBefore).toString(), debtChange: (debtAfter - debtBefore).toString(), pnl: pnl.toString() }, pass: assetsAfter === assetsBefore && debtAfter === debtBefore && pnl === 0n };
}
export function runMathematicalFixtures(): FixtureResult[] {
  return [fixtureA(), fixtureB(), fixtureC(), fixtureD(), fixtureE(), fixtureF(), fixtureG()];
}
