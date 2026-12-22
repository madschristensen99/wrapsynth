import { ScenarioDefinition, StressConfig } from '../types.js';
import { deepClone } from '../config.js';

type Mutator = (c: StressConfig, params: Record<string, unknown>) => StressConfig;

function mutate(config: StressConfig, params: Record<string, unknown>, fn: Mutator): StressConfig {
  const c = deepClone(config);
  c.scenario = { ...(c.scenario ?? {}), ...params };
  return fn(c, params);
}
function num(params: Record<string, unknown>, key: string, fallback: number): number {
  const n = Number(params[key]); return Number.isFinite(n) ? n : fallback;
}
function deterministicMarket(config: StressConfig): void {
  config.market.solAnnualizedVolatility = 0;
  config.market.xmrAnnualizedVolatility = 0;
  config.market.heavyTailed = false;
  config.market.jumpIntensityPerYear = 0;
}
function shock(config: StressConfig, asset: 'sol'|'xmr', change: number, start: number, duration: number): void {
  config.market.shocks = [...(config.market.shocks ?? []), { asset, change, startTimeSeconds: start, durationSeconds: duration }];
}

export function baselineScenario(params: Record<string, unknown> = {}): ScenarioDefinition {
  return {
    id: 'baseline', title: 'Stable baseline', description: 'Stable reference ratio, normal mint/burn demand, all actors online.',
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); return x; }),
  };
}

export function solCrashScenario(solDrop = 0.3, durationSeconds = 3600): ScenarioDefinition {
  const params = { solDrop, shockDurationSeconds: durationSeconds, id: `sol-crash-${Math.round(solDrop*100)}pct-${durationSeconds}s` };
  return {
    id: String(params.id), title: 'SOL crash', description: `SOL/USD declines ${solDrop*100}% over ${durationSeconds}s with XMR/USD constant.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); shock(x, 'sol', -solDrop, num(params,'startTimeSeconds',3600), durationSeconds); return x; }),
  };
}

export function xmrRallyScenario(xmrRise = 0.5, durationSeconds = 3600): ScenarioDefinition {
  const params = { xmrRise, shockDurationSeconds: durationSeconds, id: `xmr-rally-${Math.round(xmrRise*100)}pct-${durationSeconds}s` };
  return {
    id: String(params.id), title: 'XMR rally', description: `XMR/USD rises ${xmrRise*100}% over ${durationSeconds}s with SOL/USD constant.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); shock(x, 'xmr', xmrRise, num(params,'startTimeSeconds',3600), durationSeconds); return x; }),
  };
}

export function combinedShockScenario(solDrop = 0.4, xmrRise = 0.25, durationSeconds = 3600): ScenarioDefinition {
  const params = { solDrop, xmrRise, shockDurationSeconds: durationSeconds, id: `combined-shock-sol${Math.round(solDrop*100)}-xmr${Math.round(xmrRise*100)}-${durationSeconds}s` };
  return {
    id: String(params.id), title: 'Combined market shock', description: `SOL -${solDrop*100}% while XMR +${xmrRise*100}%.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); shock(x,'sol',-solDrop,3600,durationSeconds); shock(x,'xmr',xmrRise,3600,durationSeconds); return x; }),
  };
}

export function bankRunScenario(fraction = 0.3, durationSeconds = 7200): ScenarioDefinition {
  const params = { bankRunFraction: fraction, bankRunDurationSeconds: durationSeconds, bankRunStartSeconds: 3600, id: `bank-run-${Math.round(fraction*100)}pct-${durationSeconds}s` };
  return {
    id: String(params.id), title: 'Redemption bank run', description: `Holders request redemption of ${fraction*100}% of supply over ${durationSeconds}s.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); return x; }),
  };
}

export function liquidityWithdrawalScenario(fraction = 0.5): ScenarioDefinition {
  const params = { liquidityWithdrawalFraction: fraction, liquidityWithdrawalTimeSeconds: 3600, id: `liquidity-withdrawal-${Math.round(fraction*100)}pct` };
  return {
    id: String(params.id), title: 'Liquidity withdrawal', description: `${fraction*100}% of modeled co-LP liquidity is withdrawn where contractually permitted.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => { deterministicMarket(x); return x; }),
  };
}

export function keeperInventoryScenario(fractionOfBaseline = 0.25): ScenarioDefinition {
  const params = { keeperInventoryFraction: fractionOfBaseline, id: `keeper-inventory-${Math.round(fractionOfBaseline*100)}pct` };
  return {
    id: String(params.id), title: 'Keeper inventory exhaustion', description: `Keeper starts with ${fractionOfBaseline*100}% of baseline inventory.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => {
      const scale = (v: string) => String(Number(v) * fractionOfBaseline);
      x.keeper.initialWsol = scale(x.keeper.initialWsol);
      x.keeper.initialWsXmr = scale(x.keeper.initialWsXmr);
      // Inventory reduction changes the required initial supply allocation. Compensate
      // by assigning the removed wsXMR to ordinary users rather than inventing supply.
      const before = Number(c.keeper.initialWsXmr);
      const after = Number(x.keeper.initialWsXmr);
      x.users.initialWsXmr = String(Number(x.users.initialWsXmr) + (before - after));
      return x;
    }),
  };
}

export function keeperOutageScenario(durationSeconds = 3600, volatile = false): ScenarioDefinition {
  const params = { keeperOutageSeconds: durationSeconds, volatile, id: `keeper-outage-${durationSeconds}s${volatile?'-volatile':''}` };
  return {
    id: String(params.id), title: 'Keeper outage', description: `Peg keeper unavailable for ${durationSeconds}s.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => {
      x.keeper.outageFromSeconds = 3600; x.keeper.outageUntilSeconds = 3600 + durationSeconds;
      deterministicMarket(x);
      if (volatile) shock(x,'xmr',0.25,3600,3600);
      return x;
    }),
  };
}

export function lpOutageScenario(durationSeconds = 86400): ScenarioDefinition {
  const permanent = !Number.isFinite(durationSeconds) || durationSeconds <= 0;
  const params = { lpOutageSeconds: durationSeconds, id: permanent ? 'lp-outage-permanent' : `lp-outage-${durationSeconds}s` };
  return {
    id: String(params.id), title: 'LP outage', description: permanent ? 'LP permanently unavailable.' : `LP unavailable for ${durationSeconds}s.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: params,
    apply: c => mutate(c, params, x => {
      deterministicMarket(x);
      x.liquidityProvider.availability = permanent ? 'permanently-unavailable' : 'temporarily-unavailable';
      x.liquidityProvider.unavailableFromSeconds = 3600;
      x.liquidityProvider.unavailableUntilSeconds = permanent ? Infinity : 3600 + durationSeconds;
      // Create concurrent redemption pressure so in-flight settlement behavior is measured.
      x.scenario!.bankRunFraction = 0.25; x.scenario!.bankRunStartSeconds = 3300; x.scenario!.bankRunDurationSeconds = 3600;
      return x;
    }),
  };
}

export function auctionStressScenario(funding: 'partial'|'full'|'none' = 'partial'): ScenarioDefinition {
  const params = { id: funding === 'partial' ? 'auction-liquidity-stress' : `auction-liquidity-stress-${funding}`, funding };
  return {
    id: String(params.id), title: 'Auction liquidity stress', description: `Oracle-active market dislocation with ${funding} liquidator/external funding.`,
    profiles: ['oracle-active','hypothetical'], defaultDurationDays: 7, parameters: params,
    apply: c => mutate(c, params, x => {
      deterministicMarket(x);
      x.profile = x.profile === 'hypothetical' ? x.profile : 'oracle-active';
      x.protocol.oracleEnabled = true;
      x.durationDays = Math.max(x.durationDays, 7);
      shock(x,'xmr',1.0,3600,7200);
      if (funding === 'full' && x.liquidator) {
        // Fully funded does not mean free inventory: transfer half of the users'
        // initial issued wsXMR to the liquidator and give the bidder enough WSOL
        // to source the remainder through the finite external pool.
        // Concentrate most already-issued wsXMR in the fully funded bidder while
        // preserving exact total supply and leaving small finite user/pool floats.
        // Use two half-size vaults. This is essential: with one vault representing
        // the entire wsXMR supply, clearing all circulating debt still requires
        // acquiring nearly every outstanding unit, including irreducible AMM
        // pool dust. Tranche bids let the liquidator clear what it can fund per
        // tick instead of requiring the whole debt in one bid.
        x.liquidityProvider.count = 2;
        x.liquidityProvider.initialDebtWsXmr = '0.8';
        x.liquidityProvider.initialIdleCollateralSol = '9.6';
        x.liquidityProvider.maxCollateralTopUpSol = '0';
        x.users.initialWsXmr = '1.279';
        x.keeper.initialWsXmr = '0.02';
        x.internalLiquidity = { ...(x.internalLiquidity ?? { collateralSol: '0.6' }), wsxmr: '0.1', collateralSol: '0.6', userSource: x.internalLiquidity?.userSource ?? 'users' };
        x.externalLiquidity.wsxmr = '0.001';
        x.externalLiquidity.wsol = '0.006';
        x.liquidator.initialWsXmr = '0.2';
        x.liquidator.initialWsol = '20';
        x.liquidator.minProfitBps = 25;
      } else if (funding === 'none' && x.liquidator) {
        x.liquidator.initialWsol = '0';
        x.liquidator.initialWsXmr = '0';
      }
      x.scenario!.demandEvents = [
        { timeSeconds: 3700, type: 'market_swap', input: 'collateral', fractionOfPool: 0.35, actor: 'users' },
        { timeSeconds: 7500, type: 'market_swap', input: 'collateral', fractionOfPool: 0.25, actor: 'users' },
        { timeSeconds: 93000, type: 'redeem_par', fractionOfUserBalance: 0.2 },
      ];
      return x;
    }),
  };
}

export function oracleLifecycleScenario(): ScenarioDefinition {
  return {
    id: 'oracle-lifecycle', title: 'Oracle lifecycle', description: 'Bootstrap, TWAP maturation, enablement, deterioration and re-entry.',
    profiles: ['oracle-active'], defaultDurationDays: 30, parameters: {},
    apply: c => mutate(c, {}, x => {
      deterministicMarket(x);
      x.protocol.oracleEnabled = true;
      x.scenario!.liquidityWithdrawalFraction = 0.75;
      x.scenario!.liquidityWithdrawalTimeSeconds = Math.floor(x.durationDays * 86400 * 0.5);
      // Re-entry drill: users add replacement liquidity after the deterioration.
      // This is not an automatic oracle fallback; activation still has to mature.
      x.scenario!.demandEvents = [
        { timeSeconds: Math.floor(x.durationDays * 86400 * 0.5) + 86400, type: 'liquidity_add', fractionOfUserBalance: 0.25, actor: 'users' },
      ];
      return x;
    }),
  };
}

export function prolongedBearScenario(days = 90): ScenarioDefinition {
  return {
    id: `prolonged-bear-${days}d`, title: 'Prolonged adverse market', description: `${days}-day persistent XMR/SOL adverse movement, low volume and gradual liquidity withdrawal.`,
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: days, parameters: { days },
    apply: c => mutate(c, { days }, x => {
      x.durationDays = days;
      deterministicMarket(x);
      shock(x,'sol',-0.45,3600,Math.floor(days*86400*0.8));
      shock(x,'xmr',0.35,3600,Math.floor(days*86400*0.8));
      x.users.dailyMintVolumeWsXmr = String(Number(x.users.dailyMintVolumeWsXmr) * 0.2);
      x.users.dailyTradeVolumeWsXmr = String(Number(x.users.dailyTradeVolumeWsXmr) * 0.2);
      x.scenario!.liquidityWithdrawalFraction = 0.5;
      x.scenario!.liquidityWithdrawalTimeSeconds = Math.floor(days*86400*0.6);
      return x;
    }),
  };
}

export function correlatedFailureScenario(severity: 'moderate'|'severe' = 'moderate'): ScenarioDefinition {
  const severe = severity === 'severe';
  return {
    id: `correlated-operational-failure-${severity}`, title: 'Correlated operational failure', description: 'Market crisis plus redemption demand, thinner liquidity, keeper outage and limited LP capital.',
    profiles: ['beta-static','oracle-active','hypothetical'], defaultDurationDays: 30, parameters: { severity },
    apply: c => mutate(c, { severity }, x => {
      deterministicMarket(x);
      shock(x,'sol',severe?-0.5:-0.3,3600,21600);
      shock(x,'xmr',severe?0.5:0.2,3600,21600);
      x.scenario!.bankRunFraction = severe ? 0.5 : 0.3;
      x.scenario!.bankRunStartSeconds = 7200; x.scenario!.bankRunDurationSeconds = severe ? 7200 : 21600;
      x.keeper.outageFromSeconds = 7200; x.keeper.outageUntilSeconds = 7200 + (severe ? 86400 : 900);
      x.externalLiquidity.wsol = String(Number(x.externalLiquidity.wsol) * (severe ? 0.25 : 0.6));
      x.externalLiquidity.wsxmr = String(Number(x.externalLiquidity.wsxmr) * (severe ? 0.25 : 0.6));
      // Preserve exact initial supply allocation: move removed external wsXMR to users.
      const removed = Number(c.externalLiquidity.wsxmr) - Number(x.externalLiquidity.wsxmr);
      x.users.initialWsXmr = String(Number(x.users.initialWsXmr) + removed);
      x.liquidityProvider.maxCollateralTopUpSol = severe ? '0' : x.liquidityProvider.maxCollateralTopUpSol;
      return x;
    }),
  };
}

export function canonicalScenarioCatalog(): ScenarioDefinition[] {
  const out: ScenarioDefinition[] = [baselineScenario()];
  for (const d of [0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9]) for (const t of [300,3600,21600,86400,604800]) out.push(solCrashScenario(d,t));
  for (const r of [0.1,0.25,0.5,1,2,4]) for (const t of [300,3600,21600,86400,604800]) out.push(xmrRallyScenario(r,t));
  const combined: Array<[number,number]> = [[0.2,0.1],[0.3,0.2],[0.4,0.25],[0.45,0.3],[0.5,0.5],[0.6,1],[0.75,1.5]];
  for (const [s,x] of combined) { out.push(combinedShockScenario(s,x,300)); out.push(combinedShockScenario(s,x,86400)); }
  for (const f of [0.05,0.1,0.25,0.4,0.5,0.75,1]) for (const t of [300,1800,7200,43200,86400]) out.push(bankRunScenario(f,t));
  for (const f of [0.1,0.25,0.5,0.75,0.9]) out.push(liquidityWithdrawalScenario(f));
  for (const f of [0,0.1,0.25,0.5,1,2]) out.push(keeperInventoryScenario(f));
  for (const t of [60,300,900,3600,21600,86400,172800]) { out.push(keeperOutageScenario(t,false)); out.push(keeperOutageScenario(t,true)); }
  for (const t of [3600,21600,43200,86400,172800,604800,0]) out.push(lpOutageScenario(t));
  out.push(auctionStressScenario(), auctionStressScenario('full'), auctionStressScenario('none'), oracleLifecycleScenario(), prolongedBearScenario(90), correlatedFailureScenario('moderate'), correlatedFailureScenario('severe'));
  return out;
}

/** Compact default suite: representative coverage without a prohibitive Cartesian runtime. */
export function smokeScenarioCatalog(): ScenarioDefinition[] {
  return [
    baselineScenario(),
    solCrashScenario(0.3, 3600), solCrashScenario(0.5, 86400), solCrashScenario(0.8, 3600),
    xmrRallyScenario(0.25, 3600), xmrRallyScenario(1.0, 86400),
    combinedShockScenario(0.45, 0.3, 3600), combinedShockScenario(0.6, 1.0, 86400),
    bankRunScenario(0.3, 7200), bankRunScenario(0.75, 21600),
    liquidityWithdrawalScenario(0.5),
    keeperInventoryScenario(0.25), keeperOutageScenario(900, true), keeperOutageScenario(86400, true),
    lpOutageScenario(86400), lpOutageScenario(0),
    auctionStressScenario(), oracleLifecycleScenario(), prolongedBearScenario(90), correlatedFailureScenario('moderate'), correlatedFailureScenario('severe'),
  ];
}
