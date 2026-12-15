import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { EventQueue } from './eventQueue.js';
import { SeededRandom } from './random.js';
import { PriceProcess, HistoricalPriceProcess, HistoricalPriceRow } from '../models/priceProcess.js';
import { ProtocolModel } from '../models/protocol.js';
import { SimulationResult, StressConfig, TimeSeriesPoint, InvariantViolation } from '../types.js';
import { COLLATERAL_DECIMALS, wsolFloat, wsxmr, wsxmrFloat, WSXMR_DECIMALS } from '../models/units.js';
import { computeLpEconomics } from '../models/lpEconomics.js';

export interface SimulationOptions {
  scenarioId?: string;
  runId?: string;
  historicalRows?: HistoricalPriceRow[];
  fast?: boolean;
}

function scenarioNumber(config: StressConfig, key: string, fallback = 0): number {
  const v = config.scenario?.[key];
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function rawAmount(config: StressConfig, key: string, supply: bigint): bigint {
  const s = config.scenario?.[key];
  if (typeof s === 'string') return wsxmr(s);
  const n = Number(s ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0n;
  return supply * BigInt(Math.round(n * 1_000_000)) / 1_000_000n;
}

function sha256File(file: string): string | null {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

export function collectManifest(repoRoot: string, config: StressConfig): Record<string, unknown> {
  let commit = 'unknown';
  try { commit = execSync('git rev-parse HEAD', { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
  let programId = 'unknown';
  try {
    const lib = fs.readFileSync(path.join(repoRoot, 'solana/anchor-program/programs/wrapsynth-vault-manager/src/lib.rs'), 'utf8');
    programId = lib.match(/declare_id!\("([^"]+)"\)/)?.[1] ?? 'unknown';
  } catch {}
  const binary = path.join(repoRoot, 'solana/anchor-program/target/deploy/wrapsynth_vault_manager.so');
  const binaryHash = sha256File(binary);
  return {
    generatedAt: new Date().toISOString(),
    modelVersion: 'economic-stress/0.1.0',
    gitCommit: commit,
    programId,
    programBinarySha256: binaryHash ?? 'UNAVAILABLE',
    programBinaryPath: binaryHash ? binary : undefined,
    nodeVersion: process.version,
    platform: process.platform,
    protocolConfiguration: {
      profile: config.profile,
      oracleEnabled: config.protocol.oracleEnabled,
      collateralFloorSolPerXmr: config.protocol.collateralFloorSolPerXmr,
      globalDebtCapWsXmr: config.protocol.globalDebtCapWsXmr,
      vaultDebtCapWsXmr: config.protocol.vaultDebtCapWsXmr,
      twapWindowsSeconds: config.protocol.twapWindowsSeconds,
    },
    sourceDeploymentMismatchEvidence: [
      'docs/SOLANA_CDP_INVARIANTS.md states that historical reviewed program IDs are superseded and that the December remediation source may not match devnet.',
      'This simulator models the current source tree constants, not any live deployment unless a devnet snapshot config is explicitly supplied.',
    ],
  };
}

export class EconomicSimulation {
  readonly protocol: ProtocolModel;
  readonly price: PriceProcess;
  readonly queue = new EventQueue();
  readonly rng: SeededRandom;
  readonly timeseries: TimeSeriesPoint[] = [];
  readonly invariantViolations: InvariantViolation[] = [];
  readonly durationSeconds: number;
  readonly stepSeconds: number;
  readonly recordSeconds: number;
  private mintAccumulator = 0;
  private burnAccumulator = 0;
  private tradeAccumulator = 0;
  private lastKeeperDepletedSide: string | null = null;
  private confidenceUnmetRedemption = 0n;

  constructor(public readonly config: StressConfig, public readonly options: SimulationOptions = {}) {
    this.durationSeconds = Math.round(config.durationDays * 86400);
    this.stepSeconds = Math.max(1, Math.floor(config.priceObservationSeconds));
    this.recordSeconds = Math.max(this.stepSeconds, Math.floor(scenarioNumber(config, 'recordSeconds', Math.min(3600, Math.max(this.stepSeconds, this.durationSeconds / 2000)))));
    this.protocol = new ProtocolModel(config);
    this.price = options.historicalRows?.length ? new HistoricalPriceProcess(options.historicalRows, config.seed) : new PriceProcess(config.market, config.seed);
    this.rng = new SeededRandom(config.seed ^ 0x5eed);
    this.scheduleScenarioEvents();
  }

  private scheduleScenarioEvents(): void {
    const sc = this.config.scenario ?? {};
    // Explicit demand events use raw wsXMR decimal strings or fractions of initial supply.
    if (Array.isArray(sc.demandEvents)) {
      for (const [i, ev] of sc.demandEvents.entries()) {
        const e = ev as Record<string, unknown>;
        this.queue.push(Number(e.timeSeconds ?? 0), String(e.type ?? 'user_redemption'), e, 2);
      }
    }
    const bankFraction = scenarioNumber(this.config, 'bankRunFraction', 0);
    if (bankFraction > 0) {
      const start = scenarioNumber(this.config, 'bankRunStartSeconds', 3600);
      const duration = Math.max(this.stepSeconds, scenarioNumber(this.config, 'bankRunDurationSeconds', 86400));
      const initialSupply = this.protocol.wsxmrSupply;
      const total = initialSupply * BigInt(Math.round(bankFraction * 1_000_000)) / 1_000_000n;
      const chunks = Math.max(1, Math.min(200, Math.floor(duration / Math.max(60, this.stepSeconds))));
      let remaining = total;
      for (let i = 0; i < chunks; i++) {
        const amt = i === chunks - 1 ? remaining : total / BigInt(chunks);
        remaining -= amt;
        if (amt > 0n) this.queue.push(start + Math.floor(i * duration / chunks), 'user_redemption', { amountRaw: amt.toString(), label: 'bank-run' }, 2);
      }
      this.protocol.assumptions.bankRun = { fraction: bankFraction, totalRaw: total.toString(), start, duration, chunks };
    }
    const withdrawFraction = scenarioNumber(this.config, 'liquidityWithdrawalFraction', 0);
    if (withdrawFraction > 0) {
      this.queue.push(scenarioNumber(this.config, 'liquidityWithdrawalTimeSeconds', 3600), 'liquidity_withdrawal', { fraction: withdrawFraction }, 3);
    }
  }

  private processEvent(ev: { type: string; payload: Record<string, unknown> }, now: number): void {
    const p = ev.payload;
    if (ev.type === 'user_redemption') {
      let amount = 0n;
      if (p.amountRaw != null) amount = BigInt(String(p.amountRaw));
      else if (p.amountWsXmr != null) amount = wsxmr(String(p.amountWsXmr));
      else if (p.fractionOfSupply != null) amount = this.protocol.wsxmrSupply * BigInt(Math.round(Number(p.fractionOfSupply) * 1_000_000)) / 1_000_000n;
      if (amount > 0n) this.protocol.requestBurn('users', amount, now);
    } else if (ev.type === 'user_mint') {
      const amount = p.amountRaw != null ? BigInt(String(p.amountRaw)) : wsxmr(String(p.amountWsXmr ?? '0'));
      if (amount > 0n) this.protocol.requestMint('users', amount, now);
    } else if (ev.type === 'liquidity_withdrawal') {
      const fraction = Math.max(0, Math.min(1, Number(p.fraction ?? 0)));
      for (const v of this.protocol.vaults) {
        if (v.coLpShares <= 0n) continue;
        const shares = v.coLpShares * BigInt(Math.round(fraction * 1_000_000)) / 1_000_000n;
        if (shares <= 0n) continue;
        const beforeShares = v.coLpShares;
        const out = this.protocol.internalMarket.removeLiquidity(shares);
        v.coLpShares -= shares;
        v.deployedCollateral = v.deployedCollateral * (beforeShares - shares) / beforeShares;
        v.deployedWsXmr = v.deployedWsXmr * (beforeShares - shares) / beforeShares;
        this.protocol.ledger.transfer('internal-pool', `vault:${v.id}`, 'wsol', out.collateralOut);
        this.protocol.ledger.transfer('internal-pool', 'users', 'wsxmr', out.wsxmrOut);
        v.collateralAmount += out.collateralOut;
        this.protocol.record('liquidity_withdrawn', now, { vault: v.id, shares: shares.toString(), collateralSol: wsolFloat(out.collateralOut), wsxmr: wsxmrFloat(out.wsxmrOut), note: 'Contractual lockup restrictions are scenario inputs; this event assumes withdrawal is permitted.' });
      }
    } else if (ev.type === 'liquidity_add') {
      const actor = String(p.actor ?? 'users');
      let wsxmrAmount = 0n;
      if (p.wsxmrAmountRaw != null) wsxmrAmount = BigInt(String(p.wsxmrAmountRaw));
      else if (p.fractionOfUserBalance != null) wsxmrAmount = this.protocol.ledger.get(actor, 'wsxmr') * BigInt(Math.round(Number(p.fractionOfUserBalance) * 1_000_000)) / 1_000_000n;
      if (wsxmrAmount > 0n) {
        const required = this.protocol.internalMarket.totalShares > 0n ? this.protocol.internalMarket.proportionalCollateral(wsxmrAmount) : BigInt(String(p.collateralAmountRaw ?? '0'));
        this.protocol.addUserLiquidity(actor, wsxmrAmount, required, now);
      }
    } else if (ev.type === 'redeem_par') {
      let amount = 0n;
      if (p.amountRaw != null) amount = BigInt(String(p.amountRaw));
      else if (p.fractionOfUserBalance != null) amount = this.protocol.ledger.get('users', 'wsxmr') * BigInt(Math.round(Number(p.fractionOfUserBalance) * 1_000_000)) / 1_000_000n;
      const vaultId = String(p.vaultId ?? this.protocol.vaults[0]?.id ?? 'vault0');
      if (amount > 0n) this.protocol.redeemPar('users', vaultId, amount, now);
    } else if (ev.type === 'market_swap') {
      const actor = String(p.actor ?? 'users');
      const input = String(p.input ?? 'collateral') === 'wsxmr' ? 'wsxmr' : 'collateral';
      let amount = 0n;
      if (p.amountRaw != null) amount = BigInt(String(p.amountRaw));
      else if (p.fractionOfPool != null) {
        const reserve = input === 'collateral' ? this.protocol.internalMarket.collateralReserve : this.protocol.internalMarket.wsxmrReserve;
        amount = reserve * BigInt(Math.round(Number(p.fractionOfPool) * 1_000_000)) / 1_000_000n;
      }
      if (amount > 0n) this.protocol.swapInternal(actor, input, amount, now);
    } else if (ev.type === 'capital_injection') {
      const actor = String(p.actor ?? 'operator');
      const asset = String(p.asset ?? 'wsol');
      const amount = BigInt(String(p.amountRaw ?? '0'));
      if (amount > 0n) {
        this.protocol.ledger.credit(actor, asset, amount);
        this.protocol.record('capital_injection', now, { actor, asset, amountRaw: amount.toString(), source: String(p.source ?? 'explicit scenario') });
      }
    }
  }

  private normalDemand(now: number, dt: number): void {
    // Continuous deterministic volume approximation with seeded randomized event
    // sizes. Amounts are integerized through accumulators; no fractional token exists.
    const dayFrac = dt / 86400;
    this.mintAccumulator += wsxmrFloat(wsxmr(this.config.users.dailyMintVolumeWsXmr)) * dayFrac;
    this.burnAccumulator += wsxmrFloat(wsxmr(this.config.users.dailyBurnVolumeWsXmr)) * dayFrac;
    this.tradeAccumulator += wsxmrFloat(wsxmr(this.config.users.dailyTradeVolumeWsXmr)) * dayFrac;
    const quantum = 0.001;
    if (this.mintAccumulator >= quantum) {
      const units = Math.floor(this.mintAccumulator / quantum);
      this.mintAccumulator -= units * quantum;
      const amount = BigInt(units) * WSXMR_DECIMALS / 1000n;
      this.protocol.requestMint('users', amount, now);
    }
    if (this.burnAccumulator >= quantum) {
      const units = Math.floor(this.burnAccumulator / quantum);
      this.burnAccumulator -= units * quantum;
      const amount = BigInt(units) * WSXMR_DECIMALS / 1000n;
      this.protocol.requestBurn('users', amount, now);
    }
    if (this.tradeAccumulator >= quantum) {
      const units = Math.floor(this.tradeAccumulator / quantum);
      this.tradeAccumulator -= units * quantum;
      const amount = BigInt(units) * WSXMR_DECIMALS / 1000n;
      const dir = this.rng.nextFloat() < 0.5 ? 'wsxmr' : 'collateral';
      if (dir === 'wsxmr') {
        const budget = this.protocol.ledger.get('users', 'wsxmr');
        const amt = budget < amount ? budget : amount;
        if (amt > 0n) this.protocol.swapInternal('users', 'wsxmr', amt, now);
      } else {
        // Estimate a collateral amount near reference value, bounded by user funds.
        const refRaw = BigInt(Math.max(1, Math.round(this.price.referenceSolPerXmr() * Number(COLLATERAL_DECIMALS))));
        let collateral = amount * refRaw / WSXMR_DECIMALS;
        const budget = this.protocol.ledger.get('users', 'wsol');
        if (collateral > budget) collateral = budget;
        if (collateral > 0n) this.protocol.swapInternal('users', 'collateral', collateral, now);
      }
    }

    if (this.config.users.confidenceSensitive) {
      const val = this.protocol.valuation(this.price.referenceSolPerXmr(), now);
      if (val.economicCoverage < 1 && this.protocol.redemptionBacklog === 0n) {
        // Retry a previously rejected confidence redemption once capacity may
        // exist, but do not count the same continuing holder demand as new demand
        // on every tick. Without this state a 30-day undercovered path fabricates
        // tens of wsXMR of cumulative retry volume in a <=5 wsXMR system.
        if (this.confidenceUnmetRedemption > 0n) {
          const balance = this.protocol.ledger.get('users', 'wsxmr');
          const retry = balance < this.confidenceUnmetRedemption ? balance : this.confidenceUnmetRedemption;
          if (retry > 0n && this.protocol.requestBurn('users', retry, now)) this.confidenceUnmetRedemption = 0n;
        } else {
          const demand = this.protocol.ledger.get('users', 'wsxmr') / 20n;
          if (demand > 0n && !this.protocol.requestBurn('users', demand, now)) this.confidenceUnmetRedemption = demand;
        }
      }
    }
  }

  private point(now: number): TimeSeriesPoint {
    const ref = this.price.referenceSolPerXmr();
    const valuation = this.protocol.valuation(ref, now);
    const internalSpot = Number(this.protocol.internalMarket.spotPriceRaw()) / Number(COLLATERAL_DECIMALS);
    const externalSpot = this.protocol.externalMarket.present ? Number(this.protocol.externalMarket.spotPriceRaw()) / Number(COLLATERAL_DECIMALS) : ref;
    const risk = this.protocol.oracleRisk(now);
    let idle = 0n, locked = 0n, deployed = 0n;
    for (const v of this.protocol.vaults) { idle += v.collateralAmount - v.lockedCollateral; locked += v.lockedCollateral; deployed += v.deployedCollateral; }
    const xmrUsd = this.price.xmrUsd;
    const shortfallUsd = valuation.economicShortfallCollateral * this.price.solUsd;
    return {
      t: now,
      solUsd: this.price.solUsd,
      xmrUsd,
      referenceSolPerXmr: ref,
      internalSpotSolPerXmr: internalSpot,
      externalSpotSolPerXmr: externalSpot,
      oracleSolPerXmr: risk.active ? Number(risk.price) / Number(COLLATERAL_DECIMALS) : 0,
      protocolCoverage: valuation.protocolCoverage,
      economicCoverage: valuation.economicCoverage,
      realizableCoverage: valuation.realizableCoverage,
      supplyWsXmr: wsxmrFloat(valuation.supplyRaw),
      debtWsXmr: wsxmrFloat(valuation.debtRaw),
      idleCollateralSol: wsolFloat(idle),
      lockedCollateralSol: wsolFloat(locked),
      deployedCollateralSol: wsolFloat(deployed),
      redemptionBacklogWsXmr: wsxmrFloat(this.protocol.redemptionBacklog),
      unmetRedemptionDemandWsXmr: wsxmrFloat(this.protocol.unmetRedemptionDemand),
      keeperWsol: wsolFloat(this.protocol.ledger.get('keeper0', 'wsol')),
      keeperWsXmr: wsxmrFloat(this.protocol.ledger.get('keeper0', 'wsxmr')),
      internalDepegBps: ref > 0 ? (internalSpot / ref - 1) * 10_000 : 0,
      externalDepegBps: ref > 0 ? (externalSpot / ref - 1) * 10_000 : 0,
      activeAuctions: this.protocol.auctions.filter(a => a.active).length,
      realizedLossUsd: wsolFloat(this.protocol.realizedLossCollateral) * this.price.solUsd,
      unrealizedShortfallUsd: shortfallUsd,
    };
  }

  run(): SimulationResult {
    const startedAt = new Date().toISOString();
    let now = 0;
    let nextRecord = 0;
    this.protocol.oracle.record(0, this.protocol.internalMarket.spotPriceRaw(), this.protocol.internalMarket.totalShares);
    this.timeseries.push(this.point(0));
    while (now <= this.durationSeconds) {
      for (const ev of this.queue.popDue(now)) this.processEvent(ev, now);
      if (now > 0) {
        this.price.step(now, this.stepSeconds);
        this.normalDemand(now, this.stepSeconds);
        this.protocol.tick(now, this.stepSeconds, this.price.referenceSolPerXmr());
      } else {
        this.protocol.tick(now, this.stepSeconds, this.price.referenceSolPerXmr());
      }
      if (now >= nextRecord) {
        if (now !== 0) this.timeseries.push(this.point(now));
        nextRecord += this.recordSeconds;
        const violations = this.protocol.checkInvariants(now);
        this.invariantViolations.push(...violations);
        if (violations.some(v => v.severity === 'accounting')) break;
      }
      if (now >= this.durationSeconds) break;
      const nextEvent = this.queue.peekTime() ?? Infinity;
      // Adaptive stepping: never skip a scheduled event, but use configured cadence
      // for price/actor behavior. This keeps 365d runs practical at coarse cadence.
      const next = Math.min(now + this.stepSeconds, this.durationSeconds, Math.ceil(nextEvent));
      now = Math.max(now + 1, next);
    }
    const completedAt = new Date().toISOString();
    const finalViolations = this.protocol.checkInvariants(now);
    for (const v of finalViolations) if (!this.invariantViolations.some(x => x.timeSeconds === v.timeSeconds && x.code === v.code && x.message === v.message)) this.invariantViolations.push(v);
    const summary = this.summarize();
    const repoRoot = path.resolve(process.cwd(), '..', '..');
    return {
      runId: this.options.runId ?? `run-${Date.now()}`,
      scenarioId: this.options.scenarioId ?? String(this.config.scenario?.id ?? 'custom'),
      profile: this.config.profile,
      seed: this.config.seed,
      startedAt,
      completedAt,
      durationSeconds: this.durationSeconds,
      config: this.config,
      assumptions: this.protocol.assumptions,
      manifest: collectManifest(repoRoot, this.config),
      summary,
      timeseries: this.timeseries,
      invariantViolations: this.invariantViolations,
      events: this.protocol.events,
      actors: {
        liquidityProviders: this.protocol.lps.map((lp, i) => lp.report(wsolFloat(this.protocol.vaults[i]?.collateralAmount ?? 0n), this.config.durationDays)),
        keepers: this.protocol.keepers.map(k => k.report(this.protocol.ledger.get(k.id, 'wsol'), this.protocol.ledger.get(k.id, 'wsxmr'))),
        liquidators: this.protocol.liquidators.map(l => l.report(this.protocol.ledger.get(l.id, 'wsol'), this.protocol.ledger.get(l.id, 'wsxmr'))),
        lpEconomics: computeLpEconomics(this.protocol, this.config.durationDays, this.price.solUsd, this.price.xmrUsd),
      },
      accounting: this.protocol.accountingReport(),
    };
  }

  summarize(): Record<string, unknown> {
    const ts = this.timeseries;
    const finite = (xs: number[]) => xs.filter(Number.isFinite);
    const minEconomic = Math.min(...finite(ts.map(p => p.economicCoverage)));
    const minProtocol = Math.min(...finite(ts.map(p => p.protocolCoverage)));
    const maxBacklog = Math.max(0, ...ts.map(p => p.redemptionBacklogWsXmr));
    const maxUnmet = Math.max(0, ...ts.map(p => p.unmetRedemptionDemandWsXmr));
    const maxDepeg = Math.max(0, ...ts.map(p => Math.abs(p.internalDepegBps)));
    let depegStart: number | null = null;
    let longestDepegSeconds = 0;
    let backlogStart: number | null = null;
    let longestBacklogSeconds = 0;
    let timeUnderEconomic = 0;
    for (let i = 1; i < ts.length; i++) {
      const dt = ts[i].t - ts[i - 1].t;
      if (ts[i].economicCoverage < 1) timeUnderEconomic += dt;
      const bad = Math.abs(ts[i].internalDepegBps) > this.config.risk.maximumAcceptedDepegBps;
      if (bad && depegStart == null) depegStart = ts[i].t;
      if (!bad && depegStart != null) { longestDepegSeconds = Math.max(longestDepegSeconds, ts[i].t - depegStart); depegStart = null; }
      const hasBacklog = ts[i].redemptionBacklogWsXmr > 0;
      if (hasBacklog && backlogStart == null) backlogStart = ts[i].t;
      if (!hasBacklog && backlogStart != null) { longestBacklogSeconds = Math.max(longestBacklogSeconds, ts[i].t - backlogStart); backlogStart = null; }
    }
    if (depegStart != null && ts.length) longestDepegSeconds = Math.max(longestDepegSeconds, ts[ts.length - 1].t - depegStart);
    if (backlogStart != null && ts.length) longestBacklogSeconds = Math.max(longestBacklogSeconds, ts[ts.length - 1].t - backlogStart);
    const last = ts[ts.length - 1];
    const burns = this.protocol.redemptionMetrics;
    const completed = this.protocol.events.filter(e => e.type === 'burn_completed').length;
    const slashed = this.protocol.events.filter(e => e.type === 'burn_slashed').length;
    const rejected = this.protocol.events.filter(e => e.type === 'burn_rejected').length;
    const auctionsOpened = this.protocol.auctions.length;
    const auctionsSettled = this.protocol.auctions.filter(a => a.phase === 'settled').length;
    const accountingFailures = this.invariantViolations.filter(v => v.severity === 'accounting').length;
    return {
      scenarioStatus: accountingFailures ? 'ACCOUNTING_FAILURE' : 'COMPLETED',
      accountingInvariantFailures: accountingFailures,
      minimumEconomicCoverage: minEconomic,
      minimumProtocolCoverage: minProtocol,
      timeBelowFullEconomicCoverageSeconds: timeUnderEconomic,
      maximumRedemptionBacklogWsXmr: maxBacklog,
      maximumUnmetRedemptionDemandWsXmr: maxUnmet,
      finalOpenRedemptionBacklogWsXmr: last?.redemptionBacklogWsXmr ?? 0,
      finalExpiredUnresolvedRedemptionsWsXmr: wsxmrFloat(this.protocol.redemptions.filter(r => ['requested','proposed'].includes(r.status) && r.resolveAt <= ts[ts.length - 1].t).reduce((a, r) => a + r.amount, 0n)),
      // Backward-compatible alias retained for report consumers, but it is open
      // backlog, not proof of an expired unresolved claim.
      finalUnresolvedRedemptionsWsXmr: last?.redemptionBacklogWsXmr ?? 0,
      longestRedemptionBacklogSeconds: longestBacklogSeconds,
      unmetDemandNotLostNote: 'Rejected/unsubmitted redemption demand is tracked as unmet demand, not as a permanent loss. End-of-run open backlog may simply be within production settlement deadlines.',
      redemptionRequestedWsXmr: wsxmrFloat(burns.requested),
      redemptionAcceptedWsXmr: wsxmrFloat(burns.accepted),
      redemptionRejectedWsXmr: wsxmrFloat(burns.rejected),
      completedNativeXmrRedemptionsWsXmr: wsxmrFloat(burns.completedXmr),
      collateralCompensatedRedemptionsWsXmr: wsxmrFloat(burns.collateralCompensated),
      cancelledReturnedWsXmr: wsxmrFloat(burns.cancelledReturned),
      burnCompletionEvents: completed,
      burnSlashEvents: slashed,
      burnRejectedEvents: rejected,
      maximumInternalDepegBps: maxDepeg,
      longestDepegBeyondThresholdSeconds: longestDepegSeconds,
      keeperWsolFinal: last?.keeperWsol ?? 0,
      keeperWsXmrFinal: last?.keeperWsXmr ?? 0,
      auctionsOpened,
      auctionsSettled,
      auctionCompletionRate: auctionsOpened ? auctionsSettled / auctionsOpened : null,
      realizedLossUsdFinal: last?.realizedLossUsd ?? 0,
      unrealizedShortfallUsdFinal: last?.unrealizedShortfallUsd ?? 0,
      worstUnrealizedShortfallUsd: Math.max(0, ...ts.map(p => p.unrealizedShortfallUsd)),
      finalSupplyWsXmr: last?.supplyWsXmr ?? 0,
      finalDebtWsXmr: last?.debtWsXmr ?? 0,
      finalEconomicCoverage: last?.economicCoverage ?? NaN,
      finalProtocolCoverage: last?.protocolCoverage ?? NaN,
      lossBudgetUsd: this.config.risk.maximumAcceptedLossUsd,
      lossBudgetExceeded: (last?.realizedLossUsd ?? 0) > this.config.risk.maximumAcceptedLossUsd,
    };
  }
}

export function runSimulation(config: StressConfig, options: SimulationOptions = {}): SimulationResult {
  return new EconomicSimulation(config, options).run();
}
