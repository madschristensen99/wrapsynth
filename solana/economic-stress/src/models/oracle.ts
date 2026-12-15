import { ENDOGENOUS_LIQUIDATION_RATIO, ENDOGENOUS_MINT_RATIO, MIN_IDLE_REDEMPTION_BPS, ORACLE_MIN_EXTERNAL_CREDIT_BPS, RATIO_PRECISION, WSXMR_DECIMALS } from './units.js';

interface Observation {
  t: number;
  priceRaw: bigint; // collateral lamports per 1e8 wsXMR
  liquidityShares: bigint;
}

export interface OracleRiskSnapshot {
  active: boolean;
  shortPrice: bigint;
  mediumPrice: bigint;
  longPrice: bigint;
  mintThreshold: bigint;
  liquidationThreshold: bigint;
  harmonicLiquidity: bigint;
  price: bigint;
}

/**
 * Offline approximation of the program's bucketed multi-window endogenous risk
 * engine. It is exact for piecewise-constant prices at the simulator's fixed
 * observation cadence, but is not claimed as byte-for-byte bucket-boundary parity.
 */
export class EndogenousOracle {
  private observations: Observation[] = [];
  private readonly windows: number[];
  private readonly minLiquidity: bigint;
  private readonly minDepthValue: bigint;
  private readonly enabled: boolean;
  private readonly rateLimitBpsPerSecond: bigint;

  constructor(opts: { enabled: boolean; windowsSeconds?: number[]; minLiquidityShares?: bigint; minDepthValue?: bigint; productionRateLimit?: boolean }) {
    this.enabled = opts.enabled;
    this.windows = opts.windowsSeconds?.length === 3 ? opts.windowsSeconds : [7200, 21600, 86400];
    this.minLiquidity = opts.minLiquidityShares ?? 1000n;
    this.minDepthValue = opts.minDepthValue ?? 0n;
    this.rateLimitBpsPerSecond = opts.productionRateLimit === false ? 10_000n : 1n;
  }

  record(t: number, spotPriceRaw: bigint, liquidityShares: bigint): void {
    const last = this.observations[this.observations.length - 1];
    if (last && t < last.t) throw new Error('oracle observations must be monotonic');
    let price = spotPriceRaw;
    if (last && last.priceRaw > 0n && spotPriceRaw > 0n && t > last.t) {
      // Offline approximation of the production 1bp/s input clamp.
      const elapsed = BigInt(t - last.t);
      const maxMove = last.priceRaw * this.rateLimitBpsPerSecond * elapsed / 10_000n;
      const diff = price > last.priceRaw ? price - last.priceRaw : last.priceRaw - price;
      if (diff > maxMove && maxMove > 0n) {
        price = price > last.priceRaw ? last.priceRaw + maxMove : last.priceRaw - maxMove;
      }
    }
    this.observations.push({ t, priceRaw: price, liquidityShares });
    const cutoff = t - this.windows[2] - 7200;
    while (this.observations.length > 2 && this.observations[1].t < cutoff) this.observations.shift();
  }

  private sampleWindow(now: number, window: number): { price: bigint; liquidity: bigint } {
    if (!this.observations.length || now < window) return { price: 0n, liquidity: 0n };
    const target = now - window;
    let priceIntegral = 0n;
    let inverseLiquidityIntegral = 0n;
    let covered = 0n;
    const obs = this.observations;
    for (let i = 0; i < obs.length; i++) {
      const start = Math.max(target, obs[i].t);
      const end = i + 1 < obs.length ? Math.min(now, obs[i + 1].t) : now;
      if (end <= start) continue;
      const dt = BigInt(end - start);
      priceIntegral += obs[i].priceRaw * dt;
      if (obs[i].liquidityShares <= 0n) {
        inverseLiquidityIntegral += dt * (1n << 62n); // saturating empty-book analogue
      } else {
        inverseLiquidityIntegral += dt * (1n << 64n) / obs[i].liquidityShares;
      }
      covered += dt;
    }
    if (covered < BigInt(window) || priceIntegral === 0n || inverseLiquidityIntegral === 0n) return { price: 0n, liquidity: 0n };
    return {
      price: priceIntegral / BigInt(window),
      liquidity: BigInt(window) * (1n << 64n) / inverseLiquidityIntegral,
    };
  }

  snapshot(now: number, currentShares: bigint, externalCredit: bigint, collateralReserve: bigint, wsxmrReserve: bigint): OracleRiskSnapshot {
    const inactive: OracleRiskSnapshot = { active: false, shortPrice: 0n, mediumPrice: 0n, longPrice: 0n, mintThreshold: 0n, liquidationThreshold: 0n, harmonicLiquidity: 0n, price: 0n };
    if (!this.enabled) return inactive;
    const samples = this.windows.map(w => this.sampleWindow(now, w));
    if (samples.some(s => s.price === 0n || s.liquidity === 0n)) return inactive;
    let minLiq = samples.map(s => s.liquidity).reduce((a, b) => a < b ? a : b);
    if (minLiq > currentShares) minLiq = currentShares;
    if (minLiq < this.minLiquidity || minLiq < 1000n) return inactive;
    const requiredExternal = currentShares * ORACLE_MIN_EXTERNAL_CREDIT_BPS / 10_000n;
    if (externalCredit < requiredExternal) return inactive;
    const maxPrice = samples.map(s => s.price).reduce((a, b) => a > b ? a : b);
    const minPrice = samples.map(s => s.price).reduce((a, b) => a < b ? a : b);
    if (this.minDepthValue > 0n) {
      const wsValue = wsxmrReserve * minPrice / WSXMR_DECIMALS;
      if (collateralReserve + wsValue < this.minDepthValue) return inactive;
    }
    let mintThreshold = (maxPrice * ENDOGENOUS_MINT_RATIO + (RATIO_PRECISION - 1n)) / RATIO_PRECISION;
    let liquidationThreshold = minPrice * ENDOGENOUS_LIQUIDATION_RATIO / RATIO_PRECISION;
    if (mintThreshold < 15_000_000_000n) mintThreshold = 15_000_000_000n;
    if (liquidationThreshold === 0n) liquidationThreshold = 1n;
    return {
      active: true,
      shortPrice: samples[0].price,
      mediumPrice: samples[1].price,
      longPrice: samples[2].price,
      mintThreshold,
      liquidationThreshold,
      harmonicLiquidity: minLiq,
      price: samples[0].price,
    };
  }
}
