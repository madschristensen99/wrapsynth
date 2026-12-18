import { loadConfig, validateConfig } from './config.js';
import { runSimulation } from './engine/simulation.js';
import { baselineScenario, bankRunScenario, combinedShockScenario, keeperOutageScenario } from './scenarios/catalog.js';
import { evaluateAcceptance } from './validation/acceptance.js';

// Explicit inputs make market repricing reproducible without a live price feed.
const [sol, xmr] = process.argv.slice(2).map(Number);
if (![sol, xmr].every(n => Number.isFinite(n) && n > 0)) {
  throw new Error('Usage: npm run stress:capital -- SOL_USD XMR_USD');
}
const scenarios = [
  baselineScenario(), bankRunScenario(0.3, 7200), keeperOutageScenario(900, true),
  combinedShockScenario(0.45, 0.3, 3600), combinedShockScenario(0.6, 1, 86400),
];
const runs = [];
for (const profile of ['beta-static', 'oracle-active']) {
  const base = loadConfig(`configs/${profile}.json`);
  base.market.initialSolUsd = sol;
  base.market.initialXmrUsd = xmr;
  // Rebalance the existing allocations at the supplied reference. Do not
  // manufacture extra wsXMR to meet the runbook's depth targets.
  const reprice = (ws: string) => (Number(ws) * xmr / sol).toFixed(9);
  if (base.internalLiquidity) base.internalLiquidity.collateralSol = reprice(base.internalLiquidity.wsxmr);
  base.externalLiquidity.wsol = reprice(base.externalLiquidity.wsxmr);
  for (const idle of ['15', '18']) {
    base.liquidityProvider.initialIdleCollateralSol = idle;
    for (const scenario of scenarios) {
      const config = validateConfig(scenario.apply(base));
      const result = runSimulation(config, { scenarioId: scenario.id });
      const s = result.summary;
      if (s.accountingInvariantFailures !== 0) process.exitCode = 1;
      runs.push({
        profile, idle, scenario: scenario.id, minCoverage: s.minimumEconomicCoverage,
        lossUsd: s.realizedLossUsdFinal, maxDepegBps: s.maximumInternalDepegBps,
        accountingFailures: s.accountingInvariantFailures,
        failedCriteria: evaluateAcceptance(result).filter(a => a.pass === false).map(a => a.criterion),
      });
    }
  }
}
console.log(JSON.stringify({ sol, xmr, runs }, null, 2));
