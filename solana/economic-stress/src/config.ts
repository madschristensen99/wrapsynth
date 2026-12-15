import fs from 'node:fs';
import path from 'node:path';
import { StressConfig } from './types.js';
import { wsol, wsxmr, xmr } from './models/units.js';

export function deepClone<T>(x: T): T { return JSON.parse(JSON.stringify(x)) as T; }

function reqObj(x: unknown, name: string): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`${name} must be an object`);
  return x as Record<string, unknown>;
}
function reqNum(x: unknown, name: string, min = -Infinity): number {
  const n = Number(x);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a finite number >= ${min}`);
  return n;
}
function reqInt(x: unknown, name: string, min = 0): number {
  const n = reqNum(x, name, min);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}
function reqBool(x: unknown, name: string): boolean {
  if (typeof x !== 'boolean') throw new Error(`${name} must be boolean`);
  return x;
}

export function validateConfig(input: unknown): StressConfig {
  const c = reqObj(input, 'configuration');
  const profile = String(c.profile);
  if (!['beta-static', 'oracle-active', 'hypothetical'].includes(profile)) throw new Error(`unsupported profile ${profile}`);
  const seed = reqInt(c.seed, 'seed', 0);
  const durationDays = reqNum(c.durationDays, 'durationDays', 0);
  if (durationDays <= 0) throw new Error('durationDays must be positive');
  const priceObservationSeconds = reqInt(c.priceObservationSeconds, 'priceObservationSeconds', 1);

  const market = reqObj(c.market, 'market');
  const protocol = reqObj(c.protocol, 'protocol');
  const lp = reqObj(c.liquidityProvider, 'liquidityProvider');
  const keeper = reqObj(c.keeper, 'keeper');
  const external = reqObj(c.externalLiquidity, 'externalLiquidity');
  const users = reqObj(c.users, 'users');
  const risk = reqObj(c.risk, 'risk');

  const cfg: StressConfig = {
    profile: profile as StressConfig['profile'],
    seed,
    durationDays,
    priceObservationSeconds,
    market: {
      initialSolUsd: reqNum(market.initialSolUsd, 'market.initialSolUsd', 0),
      initialXmrUsd: reqNum(market.initialXmrUsd, 'market.initialXmrUsd', 0),
      solAnnualizedVolatility: reqNum(market.solAnnualizedVolatility, 'market.solAnnualizedVolatility', 0),
      xmrAnnualizedVolatility: reqNum(market.xmrAnnualizedVolatility, 'market.xmrAnnualizedVolatility', 0),
      returnCorrelation: reqNum(market.returnCorrelation, 'market.returnCorrelation', -1),
      heavyTailed: market.heavyTailed === true,
      jumpIntensityPerYear: Number(market.jumpIntensityPerYear ?? 0),
      jumpMean: Number(market.jumpMean ?? 0),
      jumpStddev: Number(market.jumpStddev ?? 0),
      volatilityClustering: market.volatilityClustering !== false,
      correlationRegimeStddev: Number(market.correlationRegimeStddev ?? 0),
      shocks: Array.isArray(market.shocks) ? market.shocks.map((s, i) => {
        const so = reqObj(s, `market.shocks[${i}]`);
        const asset = String(so.asset);
        if (!['sol', 'xmr'].includes(asset)) throw new Error(`market.shocks[${i}].asset must be sol or xmr`);
        return {
          asset: asset as 'sol' | 'xmr',
          change: reqNum(so.change, `market.shocks[${i}].change`, -0.999999),
          startTimeSeconds: reqInt(so.startTimeSeconds, `market.shocks[${i}].startTimeSeconds`, 0),
          durationSeconds: reqInt(so.durationSeconds, `market.shocks[${i}].durationSeconds`, 1),
        };
      }) : [],
    },
    protocol: {
      oracleEnabled: reqBool(protocol.oracleEnabled, 'protocol.oracleEnabled'),
      collateralFloorSolPerXmr: reqNum(protocol.collateralFloorSolPerXmr, 'protocol.collateralFloorSolPerXmr', 0),
      globalDebtCapWsXmr: String(protocol.globalDebtCapWsXmr),
      vaultDebtCapWsXmr: String(protocol.vaultDebtCapWsXmr),
      twapWindowsSeconds: Array.isArray(protocol.twapWindowsSeconds) ? protocol.twapWindowsSeconds.map(Number) : [7200, 21600, 86400],
      minLiquidityShares: String(protocol.minLiquidityShares ?? '1000'),
      minDepthValueSol: String(protocol.minDepthValueSol ?? '0'),
      externalCreditBps: Number(protocol.externalCreditBps ?? 5000),
      hypothetical: protocol.hypothetical === true || profile === 'hypothetical',
      label: protocol.label == null ? undefined : String(protocol.label),
    },
    liquidityProvider: {
      count: reqInt(lp.count, 'liquidityProvider.count', 1),
      initialDebtWsXmr: String(lp.initialDebtWsXmr),
      initialIdleCollateralSol: String(lp.initialIdleCollateralSol ?? lp.initialCollateralSol ?? '0'),
      initialCollateralSol: lp.initialCollateralSol == null ? undefined : String(lp.initialCollateralSol),
      initialXmrInventory: String(lp.initialXmrInventory),
      mintFeeBps: reqInt(lp.mintFeeBps, 'liquidityProvider.mintFeeBps', 0),
      burnRewardBps: reqInt(lp.burnRewardBps, 'liquidityProvider.burnRewardBps', 0),
      availability: (lp.availability ?? 'cooperative') as never,
      unavailableFromSeconds: Number(lp.unavailableFromSeconds ?? NaN),
      unavailableUntilSeconds: Number(lp.unavailableUntilSeconds ?? NaN),
      reactionSeconds: Number(lp.reactionSeconds ?? 300),
      operatingCostUsdPerDay: Number(lp.operatingCostUsdPerDay ?? 0),
      capitalOpportunityCostAnnual: Number(lp.capitalOpportunityCostAnnual ?? 0),
      maxCollateralTopUpSol: String(lp.maxCollateralTopUpSol ?? '0'),
      coLpFraction: Number(lp.coLpFraction ?? 0),
    },
    keeper: {
      enabled: reqBool(keeper.enabled, 'keeper.enabled'),
      reactionSeconds: reqInt(keeper.reactionSeconds, 'keeper.reactionSeconds', 1),
      initialWsol: String(keeper.initialWsol),
      initialWsXmr: String(keeper.initialWsXmr),
      automaticReplenishment: reqBool(keeper.automaticReplenishment, 'keeper.automaticReplenishment'),
      maxTradeFractionOfPool: Number(keeper.maxTradeFractionOfPool ?? 0.1),
      minProfitBps: Number(keeper.minProfitBps ?? 20),
      outageFromSeconds: keeper.outageFromSeconds == null ? undefined : Number(keeper.outageFromSeconds),
      outageUntilSeconds: keeper.outageUntilSeconds == null ? undefined : Number(keeper.outageUntilSeconds),
      replenishmentDelaySeconds: Number(keeper.replenishmentDelaySeconds ?? 3600),
    },
    externalLiquidity: {
      enabled: reqBool(external.enabled, 'externalLiquidity.enabled'),
      wsol: String(external.wsol),
      wsxmr: String(external.wsxmr),
      providerCapitalWsol: String(external.providerCapitalWsol ?? external.wsol),
      providerCapitalWsXmr: String(external.providerCapitalWsXmr ?? external.wsxmr),
    },
    users: {
      holderCount: reqInt(users.holderCount, 'users.holderCount', 1),
      initialWsXmr: String(users.initialWsXmr),
      initialWsol: String(users.initialWsol),
      initialXmr: String(users.initialXmr ?? '0'),
      dailyMintVolumeWsXmr: String(users.dailyMintVolumeWsXmr),
      dailyBurnVolumeWsXmr: String(users.dailyBurnVolumeWsXmr),
      dailyTradeVolumeWsXmr: String(users.dailyTradeVolumeWsXmr),
      confidenceSensitive: reqBool(users.confidenceSensitive, 'users.confidenceSensitive'),
    },
    internalLiquidity: c.internalLiquidity ? (() => { const il = reqObj(c.internalLiquidity, 'internalLiquidity'); return { wsxmr: String(il.wsxmr ?? '0'), collateralSol: String(il.collateralSol ?? '0'), userSource: il.userSource == null ? undefined : String(il.userSource) }; })() : undefined,
    liquidator: c.liquidator ? (() => {
      const lq = reqObj(c.liquidator, 'liquidator');
      return {
        initialWsol: String(lq.initialWsol ?? '0'),
        initialWsXmr: String(lq.initialWsXmr ?? '0'),
        minProfitBps: Number(lq.minProfitBps ?? 100),
        reactionSeconds: Number(lq.reactionSeconds ?? 60),
        maxVaultDebtWsXmr: String(lq.maxVaultDebtWsXmr ?? '1000000'),
      };
    })() : undefined,
    risk: {
      maximumAcceptedLossUsd: reqNum(risk.maximumAcceptedLossUsd, 'risk.maximumAcceptedLossUsd', 0),
      maximumAcceptedDepegBps: reqNum(risk.maximumAcceptedDepegBps, 'risk.maximumAcceptedDepegBps', 0),
      maximumDepegDurationMinutes: reqNum(risk.maximumAcceptedDepegDurationMinutes ?? risk.maximumDepegDurationMinutes, 'risk.maximumDepegDurationMinutes', 0),
    },
    scenario: c.scenario as Record<string, unknown> | undefined,
    metadata: c.metadata as Record<string, unknown> | undefined,
  };

  if (cfg.market.initialSolUsd <= 0 || cfg.market.initialXmrUsd <= 0) throw new Error('initial prices must be positive');
  if (Math.abs(cfg.market.returnCorrelation) > 1) throw new Error('market.returnCorrelation must be in [-1,1]');
  if (cfg.protocol.collateralFloorSolPerXmr < 12 && cfg.profile !== 'hypothetical') {
    throw new Error('production profiles reject collateral floors below the compiled 12 SOL/wsXMR minimum');
  }
  if (cfg.liquidityProvider.mintFeeBps > 1000 || cfg.liquidityProvider.burnRewardBps > 1000) throw new Error('fee bps exceed production cap');
  if ((cfg.liquidityProvider.coLpFraction ?? 0) < 0 || (cfg.liquidityProvider.coLpFraction ?? 0) > 1) throw new Error('coLpFraction must be in [0,1]');

  // Economic starting states must be complete: every initial wsXMR held by users,
  // keepers, liquidators or pools must be backed by modeled vault issuance. This
  // validation happens before simulation and prevents silent inventory creation.
  const initialDebt = wsxmr(cfg.liquidityProvider.initialDebtWsXmr) * BigInt(cfg.liquidityProvider.count);
  const initialAllocated = wsxmr(cfg.users.initialWsXmr) + wsxmr(cfg.keeper.initialWsXmr)
    + wsxmr(cfg.internalLiquidity?.wsxmr ?? '0')
    + (cfg.externalLiquidity.enabled ? wsxmr(cfg.externalLiquidity.wsxmr) : 0n)
    + wsxmr(cfg.liquidator?.initialWsXmr ?? '0');
  if (initialAllocated !== initialDebt) {
    throw new Error(`incomplete economic starting state: initial wsXMR allocations (${initialAllocated}) do not equal initial modeled debt/supply (${initialDebt})`);
  }

  // Parse every token field now so malformed configurations fail before simulation.
  wsxmr(cfg.protocol.globalDebtCapWsXmr); wsxmr(cfg.protocol.vaultDebtCapWsXmr);
  wsxmr(cfg.liquidityProvider.initialDebtWsXmr); wsol(cfg.liquidityProvider.initialIdleCollateralSol); xmr(cfg.liquidityProvider.initialXmrInventory);
  wsol(cfg.keeper.initialWsol); wsxmr(cfg.keeper.initialWsXmr);
  wsol(cfg.externalLiquidity.wsol); wsxmr(cfg.externalLiquidity.wsxmr);
  wsxmr(cfg.users.initialWsXmr); wsol(cfg.users.initialWsol);
  wsxmr(cfg.users.dailyMintVolumeWsXmr); wsxmr(cfg.users.dailyBurnVolumeWsXmr); wsxmr(cfg.users.dailyTradeVolumeWsXmr); xmr(cfg.users.initialXmr);
  if (cfg.internalLiquidity) { wsxmr(cfg.internalLiquidity.wsxmr); wsol(cfg.internalLiquidity.collateralSol); }
  return cfg;
}

export function loadConfig(file: string): StressConfig {
  const p = path.resolve(file);
  return validateConfig(JSON.parse(fs.readFileSync(p, 'utf8')));
}

export function applyOverrides(config: StressConfig, overrides: Record<string, unknown>): StressConfig {
  const merged = deepClone(config) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(overrides)) {
    const parts = k.split('.');
    let cur: Record<string, unknown> = merged;
    for (const part of parts.slice(0, -1)) {
      if (!cur[part] || typeof cur[part] !== 'object') cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]] = v;
  }
  return validateConfig(merged);
}
