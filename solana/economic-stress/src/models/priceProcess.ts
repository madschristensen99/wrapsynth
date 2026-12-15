import { SeededRandom } from '../engine/random.js';
import { MarketConfig, ShockSpec } from '../types.js';

const SECONDS_PER_YEAR = 365.25 * 86400;

/**
 * External reference price process. This is simulation ground truth only: the
 * protocol never sees SOL/USD or XMR/USD. Floating point is deliberately used
 * here because it is a statistical input, not authoritative token accounting.
 */
export class PriceProcess {
  solUsd: number;
  xmrUsd: number;
  private rng: SeededRandom;
  private activeShocks: ShockSpec[];
  private pendingShocks: ShockSpec[];
  private shockConsumed = new Map<ShockSpec, number>();
  private volatilityLogMultiplier = 0;
  private correlationState = 0;

  constructor(public readonly config: MarketConfig, seed: number) {
    if (config.initialSolUsd <= 0 || config.initialXmrUsd <= 0) throw new Error('initial prices must be positive');
    this.solUsd = config.initialSolUsd;
    this.xmrUsd = config.initialXmrUsd;
    this.rng = new SeededRandom(seed);
    this.pendingShocks = [...(config.shocks ?? [])].sort((a, b) => a.startTimeSeconds - b.startTimeSeconds);
    this.activeShocks = [];
  }

  referenceSolPerXmr(): number { return this.xmrUsd / this.solUsd; }

  private shockDrift(shock: ShockSpec, now: number, dt: number): number {
    const total = Math.log1p(shock.change);
    const start = shock.startTimeSeconds;
    const end = start + Math.max(1, shock.durationSeconds);
    // `now` is the end of the integration interval [now-dt, now]. Count only
    // the exact overlap so instantaneous shocks are applied once and long shocks
    // reach their intended log-linear endpoint independent of simulator cadence.
    const intervalStart = now - dt;
    const overlap = Math.max(0, Math.min(now, end) - Math.max(intervalStart, start));
    if (overlap <= 0) return 0;
    return total * overlap / Math.max(1, shock.durationSeconds);
  }

  step(now: number, dt: number): void {
    let solShock = 0, xmrShock = 0;
    for (const s of this.config.shocks ?? []) {
      const d = this.shockDrift(s, now, dt);
      if (s.asset === 'sol') solShock += d; else xmrShock += d;
    }

    let z1 = this.rng.nextNormal();
    let z2i = this.rng.nextNormal();
    if (this.config.heavyTailed) {
      // Student-t-like scale mixture, preserving deterministic seeded replay.
      z1 *= Math.abs(this.rng.nextHeavyTailScale(4));
      z2i *= Math.abs(this.rng.nextHeavyTailScale(4));
    }
    // Simple seeded volatility-clustering and correlation-regime processes.
    // These are statistical inputs only; no future information is used.
    const regimeDt = dt / (7 * 86400);
    const meanReversion = 1 - Math.exp(-Math.max(0, regimeDt));
    if (this.config.volatilityClustering !== false) {
      this.volatilityLogMultiplier += -this.volatilityLogMultiplier * meanReversion + 0.35 * Math.sqrt(Math.max(meanReversion, 1e-12)) * this.rng.nextNormal();
      this.volatilityLogMultiplier = Math.max(-1.2, Math.min(1.2, this.volatilityLogMultiplier));
    }
    const corrWidth = Math.max(0, this.config.correlationRegimeStddev ?? 0);
    if (corrWidth > 0) {
      this.correlationState += -this.correlationState * meanReversion + corrWidth * Math.sqrt(Math.max(meanReversion, 1e-12)) * this.rng.nextNormal();
      this.correlationState = Math.max(-0.95, Math.min(0.95, this.correlationState));
    }
    const rho = Math.max(-0.99, Math.min(0.99, this.config.returnCorrelation + this.correlationState));
    const volMultiplier = Math.exp(this.volatilityLogMultiplier);
    const z2 = rho * z1 + Math.sqrt(Math.max(0, 1 - rho * rho)) * z2i;
    const sqrtT = Math.sqrt(dt / SECONDS_PER_YEAR);
    let solRet = this.config.solAnnualizedVolatility * volMultiplier * sqrtT * z1 + solShock;
    let xmrRet = this.config.xmrAnnualizedVolatility * volMultiplier * sqrtT * z2 + xmrShock;

    const jumpIntensity = this.config.jumpIntensityPerYear ?? 0;
    if (jumpIntensity > 0 && this.rng.nextFloat() < jumpIntensity * dt / SECONDS_PER_YEAR) {
      const jump = (this.config.jumpMean ?? 0) + (this.config.jumpStddev ?? 0) * this.rng.nextNormal();
      // Market crises usually gap both assets, with independent sign information
      // encoded in the shock schedule rather than hidden in the random process.
      solRet += jump;
      xmrRet += jump * 0.5;
    }

    // Protect against numerical non-positive paths while making model limitation explicit.
    this.solUsd = Math.max(1e-12, this.solUsd * Math.exp(solRet));
    this.xmrUsd = Math.max(1e-12, this.xmrUsd * Math.exp(xmrRet));
  }
}

export interface HistoricalPriceRow {
  timestamp: number; // unix seconds UTC
  solUsd: number;
  xmrUsd: number;
}

export class HistoricalPriceProcess extends PriceProcess {
  private index = 0;
  constructor(private rows: HistoricalPriceRow[], seed = 0) {
    if (!rows.length) throw new Error('historical replay requires at least one row');
    super({
      initialSolUsd: rows[0].solUsd,
      initialXmrUsd: rows[0].xmrUsd,
      solAnnualizedVolatility: 0,
      xmrAnnualizedVolatility: 0,
      returnCorrelation: 0,
      shocks: [],
    }, seed);
  }
  override step(now: number, _dt: number): void {
    // Simulation time is relative to the first historical timestamp. Use the
    // latest observation not after the current simulated time; do not silently
    // interpolate across gaps or consume one candle per simulator tick.
    const target = this.rows[0].timestamp + now;
    while (this.index < this.rows.length - 1 && this.rows[this.index + 1].timestamp <= target) this.index++;
    this.solUsd = this.rows[this.index].solUsd;
    this.xmrUsd = this.rows[this.index].xmrUsd;
  }
}
