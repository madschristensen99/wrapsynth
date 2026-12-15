import { StressConfig, SimulationResult } from './types.js';
import { runSimulation } from './engine/simulation.js';
import { summarizeNumeric, normalConfidenceInterval } from './engine/metrics.js';
import { deepClone, validateConfig } from './config.js';
import { SeededRandom } from './engine/random.js';

function decimalToken(x: number): string {
  return x.toFixed(8).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

export interface MonteCarloOptions {
  paths: number;
  seed: number;
  completedPathLimit?: number;
  saveWorst?: number;
}

export function runMonteCarlo(base: StressConfig, opts: MonteCarloOptions): { aggregate: Record<string, unknown>; worst: SimulationResult[]; invalid: Array<{ path: number; seed: number; error: string }>; completed: number } {
  const outcomes: Array<Record<string, number>> = [];
  const worstResults: SimulationResult[] = [];
  const invalid: Array<{ path: number; seed: number; error: string }> = [];
  let completed = 0;
  for (let i = 0; i < opts.paths; i++) {
    const seed = opts.seed + i;
    const cfg = deepClone(base);
    cfg.seed = seed;
    // Operational uncertainty is part of the stochastic model, not free noise
    // after the fact. Deterministic per-path multipliers jitter actor latency
    // and demand intensity while preserving exact integer accounting.
    const arng = new SeededRandom(seed ^ 0xa7c0);
    cfg.keeper.reactionSeconds = Math.max(1, Math.round(cfg.keeper.reactionSeconds * arng.nextRange(0.5, 2.0)));
    cfg.liquidityProvider.reactionSeconds = Math.max(1, Math.round(Number(cfg.liquidityProvider.reactionSeconds ?? 300) * arng.nextRange(0.75, 1.75)));
    const demandMultiplier = arng.nextRange(0.5, 1.75);
    cfg.users.dailyMintVolumeWsXmr = decimalToken(Number(cfg.users.dailyMintVolumeWsXmr) * demandMultiplier);
    cfg.users.dailyBurnVolumeWsXmr = decimalToken(Number(cfg.users.dailyBurnVolumeWsXmr) * demandMultiplier);
    cfg.users.dailyTradeVolumeWsXmr = decimalToken(Number(cfg.users.dailyTradeVolumeWsXmr) * demandMultiplier);
    cfg.metadata = { ...(cfg.metadata ?? {}), stochasticActorAssumptions: { keeperLatencyMultiplierPathDependent: '0.5x-2x uniform', lpLatencyMultiplierPathDependent: '0.75x-1.75x uniform', demandMultiplierPathDependent: demandMultiplier } };
    try {
      const result = runSimulation(cfg, { scenarioId: 'monte-carlo', runId: `mc-${seed}` });
      completed++;
      const s = result.summary as any;
      const row = {
        minimumEconomicCoverage: Number(s.minimumEconomicCoverage),
        realizedLossUsd: Number(s.realizedLossUsdFinal),
        worstUnrealizedShortfallUsd: Number(s.worstUnrealizedShortfallUsd),
        maximumRedemptionBacklogWsXmr: Number(s.maximumRedemptionBacklogWsXmr),
        maximumInternalDepegBps: Number(s.maximumInternalDepegBps),
        longestDepegBeyondThresholdSeconds: Number(s.longestDepegBeyondThresholdSeconds),
        keeperDepleted: Number(s.keeperWsXmrFinal) === 0 || Number(s.keeperWsolFinal) === 0 ? 1 : 0,
        delayedRedemptions: Number(s.longestRedemptionBacklogSeconds) > Math.max(3600, Number(cfg.liquidityProvider.reactionSeconds ?? 900) * 2) ? 1 : 0,
        unresolvedObligations: Number(s.finalExpiredUnresolvedRedemptionsWsXmr ?? 0) > 0 ? 1 : 0,
        economicUndercoverage: Number(s.minimumEconomicCoverage) < 1 ? 1 : 0,
        realizedLossFlag: Number(s.realizedLossUsdFinal) > 0 ? 1 : 0,
      };
      outcomes.push(row);
      worstResults.push(result);
      worstResults.sort((a, b) => Number((b.summary as any).worstUnrealizedShortfallUsd) - Number((a.summary as any).worstUnrealizedShortfallUsd));
      worstResults.splice(opts.saveWorst ?? 5);
    } catch (e) {
      invalid.push({ path: i, seed, error: (e as Error).message });
    }
  }
  const metricNames = outcomes.length ? Object.keys(outcomes[0]) : [];
  const stats: Record<string, unknown> = {};
  const lowerIsAdverse = new Set(['minimumEconomicCoverage']);
  for (const m of metricNames) {
    const xs = outcomes.map(o => Number(o[m])).filter(Number.isFinite);
    const baseStats = summarizeNumeric(xs);
    if (lowerIsAdverse.has(m)) {
      const sorted = [...xs].sort((a, b) => a - b);
      const cutoff = sorted[Math.max(0, Math.floor(sorted.length * 0.05))] ?? NaN;
      const tail = sorted.filter(x => x <= cutoff);
      stats[m] = {
        ...baseStats,
        p90Adverse: sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.1)] : NaN,
        p95Adverse: sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.05)] : NaN,
        p99Adverse: sorted.length ? sorted[Math.floor((sorted.length - 1) * 0.01)] : NaN,
        worst: sorted[0] ?? NaN,
        conditionalExpectedShortfall5pct: tail.length ? tail.reduce((a, b) => a + b, 0) / tail.length : NaN,
        adverseDirection: 'lower',
        confidence: normalConfidenceInterval(xs),
      };
    } else {
      const sorted = [...xs].sort((a, b) => a - b);
      const cutoff = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? NaN;
      const tail = sorted.filter(x => x >= cutoff);
      stats[m] = { ...baseStats, conditionalExpectedShortfall5pct: tail.length ? tail.reduce((a, b) => a + b, 0) / tail.length : NaN, adverseDirection: 'higher', confidence: normalConfidenceInterval(xs) };
    }
  }
  const fraction = (flag: string) => outcomes.length ? outcomes.filter(o => o[flag] > 0).length / outcomes.length : NaN;
  return {
    completed,
    worst: worstResults,
    invalid,
    aggregate: {
      requestedPaths: opts.paths,
      completedPaths: completed,
      invalidPaths: invalid.length,
      invalidPathDetails: invalid,
      fractions: {
        economicUndercoverage: fraction('economicUndercoverage'),
        realizedLosses: fraction('realizedLossFlag'),
        keeperDepletion: fraction('keeperDepleted'),
        delayedRedemptions: fraction('delayedRedemptions'),
        unresolvedObligations: fraction('unresolvedObligations'),
      },
      statistics: stats,
      modelCalibrationWarning: 'Synthetic path frequencies are conditional on uncalibrated model assumptions and must not be reported as real-world probabilities.',
      seed: opts.seed,
    },
  };
}

export function sweepParameter(base: StressConfig, parameter: string): Array<{ label: string; config: StressConfig }> {
  const mk = (label: string, mutate: (c: StressConfig) => void) => {
    const c = deepClone(base); mutate(c); c.scenario = { ...(c.scenario ?? {}), sweepParameter: parameter, sweepValue: label };
    return { label, config: validateConfig(c) };
  };
  if (parameter === 'collateral-floor') {
    return [8, 10, 12, 15, 18, 20, 24, 30].map(x => mk(`${x}-sol-per-wsxmr`, c => {
      c.profile = 'hypothetical'; c.protocol.hypothetical = true; c.protocol.collateralFloorSolPerXmr = x;
      // A floor sweep must change the committed vault backing as well as the
      // validation constant; otherwise higher-floor rows are merely underfunded
      // versions of the same 12-SOL initial state.
      const debt = Number(c.liquidityProvider.initialDebtWsXmr);
      c.liquidityProvider.initialIdleCollateralSol = String(x * debt);
    }));
  }
  if (parameter === 'debt-cap') {
    const refUsd = base.market.initialXmrUsd;
    return [500, 1000, 2500, 5000, 10000, 25000, 50000, 100000].map(usd => {
      const tokens = usd / refUsd;
      return mk(`usd${usd}-at-init`, c => {
        c.profile = 'hypothetical'; c.protocol.hypothetical = true;
        c.protocol.globalDebtCapWsXmr = tokens.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
        c.protocol.vaultDebtCapWsXmr = (tokens / 5).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
        c.scenario = { ...(c.scenario ?? {}), tokenCapNote: 'Token-denominated cap converted at initialization; it is not a permanent USD cap.' };
      });
    });
  }
  if (parameter === 'pool-depth') {
    return [0.5, 1, 2, 3, 5, 10].map(x => mk(`${x}x-largest-vault`, c => {
      const backing = Number(c.liquidityProvider.initialIdleCollateralSol);
      c.internalLiquidity = { ...(c.internalLiquidity ?? { wsxmr: '0', collateralSol: '0' }), collateralSol: String(backing * x / 2) };
      c.scenario = { ...(c.scenario ?? {}), note: 'sweep changes collateral leg only; wsXMR leg/supply consistency must be reviewed' };
    }));
  }
  if (parameter === 'idle-collateral') {
    return [0.2, 0.3, 0.4, 0.5, 0.6, 0.75, 1].map(x => mk(`${Math.round(x * 100)}pct`, c => {
      const deployed = Number(c.internalLiquidity?.collateralSol ?? '0');
      const total = Number(c.liquidityProvider.initialIdleCollateralSol) + deployed;
      c.liquidityProvider.initialIdleCollateralSol = String(total * x);
      if (c.internalLiquidity) c.internalLiquidity.collateralSol = String(total * (1 - x));
    }));
  }
  if (parameter === 'keeper-inventory') {
    return [0, 0.1, 0.25, 0.5, 1, 2].map(x => mk(`${Math.round(x * 100)}pct-baseline`, c => {
      const oldWsol = Number(c.keeper.initialWsol), oldWs = Number(c.keeper.initialWsXmr);
      const fmt = (n: number) => n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
      c.keeper.initialWsol = fmt(oldWsol * x); c.keeper.initialWsXmr = fmt(oldWs * x);
      c.users.initialWsXmr = fmt(Number(c.users.initialWsXmr) + (oldWs - Number(c.keeper.initialWsXmr)));
    }));
  }
  if (parameter === 'keeper-reaction') {
    return [5, 15, 30, 60, 120, 300].map(x => mk(`${x}s`, c => { c.keeper.reactionSeconds = x; }));
  }
  throw new Error(`unknown sweep parameter ${parameter}; supported: collateral-floor, debt-cap, pool-depth, idle-collateral, keeper-inventory, keeper-reaction`);
}
