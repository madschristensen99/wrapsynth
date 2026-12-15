import { integerSqrt, SWAP_FEE_DENOMINATOR, SWAP_FEE_NUMERATOR, WSXMR_DECIMALS, FEE_INDEX_PRECISION } from './units.js';

export interface SwapResult {
  amountIn: bigint;
  amountOut: bigint;
  feeInInputToken: bigint;
  reserveInAfter: bigint;
  reserveOutAfter: bigint;
}

/**
 * Exact integer constant-product market implementing the production formula:
 * effectiveIn=floor(input*997/1000), output=floor(effectiveIn*out/(in+effectiveIn)).
 * Fees remain physically inside reserves and are separately indexed.
 */
export class ConstantProductMarket {
  collateralReserve: bigint;
  wsxmrReserve: bigint;
  totalShares: bigint;
  collateralFeeIndex = 0n;
  wsxmrFeeIndex = 0n;
  collateralFeesUnclaimed = 0n;
  wsxmrFeesUnclaimed = 0n;
  lastSwapTime = -1;

  constructor(collateralReserve = 0n, wsxmrReserve = 0n, totalShares = 0n) {
    if (collateralReserve < 0n || wsxmrReserve < 0n || totalShares < 0n) throw new Error('negative market state');
    this.collateralReserve = collateralReserve;
    this.wsxmrReserve = wsxmrReserve;
    this.totalShares = totalShares;
  }

  spotPriceRaw(): bigint {
    if (this.wsxmrReserve === 0n) return 0n;
    return this.collateralReserve * WSXMR_DECIMALS / this.wsxmrReserve;
  }

  quoteSwap(amountIn: bigint, input: 'collateral' | 'wsxmr'): bigint {
    if (amountIn <= 0n) throw new Error('zero swap input');
    const reserveIn = input === 'collateral' ? this.collateralReserve : this.wsxmrReserve;
    const reserveOut = input === 'collateral' ? this.wsxmrReserve : this.collateralReserve;
    if (reserveIn <= 0n || reserveOut <= 0n) throw new Error('market is not active');
    const effectiveIn = amountIn * SWAP_FEE_NUMERATOR / SWAP_FEE_DENOMINATOR;
    if (effectiveIn <= 0n) throw new Error('input rounds to zero');
    const out = effectiveIn * reserveOut / (reserveIn + effectiveIn);
    if (out <= 0n) throw new Error('output rounds to zero');
    return out;
  }

  private incrementFeeIndex(asset: 'collateral' | 'wsxmr', fee: bigint): void {
    if (fee === 0n) return;
    if (this.totalShares <= 0n) throw new Error('cannot index fee without shares');
    const delta = fee * FEE_INDEX_PRECISION / this.totalShares;
    if (asset === 'collateral') {
      this.collateralFeeIndex += delta;
      this.collateralFeesUnclaimed += fee;
    } else {
      this.wsxmrFeeIndex += delta;
      this.wsxmrFeesUnclaimed += fee;
    }
  }

  /** Numeric reserve mutation only; callers must move real ledger balances atomically around it. */
  applySwap(amountIn: bigint, input: 'collateral' | 'wsxmr', now = 0): SwapResult {
    const amountOut = this.quoteSwap(amountIn, input);
    const effectiveIn = amountIn * SWAP_FEE_NUMERATOR / SWAP_FEE_DENOMINATOR;
    const fee = amountIn - effectiveIn;
    if (input === 'collateral') {
      this.collateralReserve += amountIn;
      this.wsxmrReserve -= amountOut;
      this.incrementFeeIndex('collateral', fee);
    } else {
      this.wsxmrReserve += amountIn;
      this.collateralReserve -= amountOut;
      this.incrementFeeIndex('wsxmr', fee);
    }
    this.lastSwapTime = now;
    return {
      amountIn,
      amountOut,
      feeInInputToken: fee,
      reserveInAfter: input === 'collateral' ? this.collateralReserve : this.wsxmrReserve,
      reserveOutAfter: input === 'collateral' ? this.wsxmrReserve : this.collateralReserve,
    };
  }


  /** Conservative exact-input collateral cost to acquire at least amountOut wsXMR. */
  executableCollateralCostForWsXmr(amountOut: bigint): bigint | null {
    if (amountOut <= 0n || amountOut >= this.wsxmrReserve || this.collateralReserve <= 0n) return null;
    let lo = 1n, hi = this.collateralReserve + 1n;
    const maxHi = this.collateralReserve * 1_000_000n + 1n;
    for (;;) {
      let out = 0n;
      try { out = this.quoteSwap(hi, 'collateral'); } catch { out = 0n; }
      if (out >= amountOut) break;
      if (hi >= maxHi) return null;
      hi = hi * 2n > maxHi ? maxHi : hi * 2n;
    }
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      let out = 0n;
      try { out = this.quoteSwap(mid, 'collateral'); } catch { out = 0n; }
      if (out >= amountOut) hi = mid; else lo = mid + 1n;
    }
    try { return this.quoteSwap(lo, 'collateral') >= amountOut ? lo : null; } catch { return null; }
  }

  proportionalCollateral(wsxmrAmount: bigint): bigint {
    if (this.wsxmrReserve === 0n) return 0n;
    return (wsxmrAmount * this.collateralReserve + this.wsxmrReserve - 1n) / this.wsxmrReserve;
  }

  sharesForDeposit(collateralAmount: bigint, wsxmrAmount: bigint): bigint {
    if (this.totalShares === 0n) return integerSqrt(collateralAmount * wsxmrAmount);
    if (this.collateralReserve === 0n || this.wsxmrReserve === 0n) return 0n;
    const cshares = collateralAmount * this.totalShares / this.collateralReserve;
    const wshares = wsxmrAmount * this.totalShares / this.wsxmrReserve;
    return cshares < wshares ? cshares : wshares;
  }

  addBalancedLiquidity(collateralAmount: bigint, wsxmrAmount: bigint): { shares: bigint; collateralUsed: bigint; wsxmrUsed: bigint } {
    if (collateralAmount <= 0n || wsxmrAmount <= 0n) throw new Error('zero liquidity deposit');
    let collateralUsed = collateralAmount;
    if (this.totalShares > 0n) {
      const required = this.proportionalCollateral(wsxmrAmount);
      if (required > collateralAmount) {
        // Caller supplied insufficient collateral for the wsXMR leg. The program
        // requires exact proportions; model callers should size using this method.
        throw new Error(`insufficient proportional collateral: need ${required}, have ${collateralAmount}`);
      }
      collateralUsed = required;
    }
    const shares = this.sharesForDeposit(collateralUsed, wsxmrAmount);
    if (shares <= 0n) throw new Error('deposit mints zero shares');
    this.collateralReserve += collateralUsed;
    this.wsxmrReserve += wsxmrAmount;
    this.totalShares += shares;
    return { shares, collateralUsed, wsxmrUsed: wsxmrAmount };
  }

  removeLiquidity(shares: bigint): { collateralOut: bigint; wsxmrOut: bigint } {
    if (shares <= 0n || shares > this.totalShares) throw new Error(`invalid share withdrawal ${shares}/${this.totalShares}`);
    const collateralOut = shares * this.collateralReserve / this.totalShares;
    const wsxmrOut = shares * this.wsxmrReserve / this.totalShares;
    this.collateralReserve -= collateralOut;
    this.wsxmrReserve -= wsxmrOut;
    this.totalShares -= shares;
    return { collateralOut, wsxmrOut };
  }
}

export class ExternalMarket extends ConstantProductMarket {
  constructor(collateralReserve: bigint, wsxmrReserve: bigint, public readonly present: boolean) {
    super(collateralReserve, wsxmrReserve, collateralReserve > 0n && wsxmrReserve > 0n ? integerSqrt(collateralReserve * wsxmrReserve) : 0n);
  }
  executableCollateralCostForWsXmr(amountOut: bigint): bigint | null {
    if (!this.present || amountOut <= 0n || amountOut >= this.wsxmrReserve) return null;
    // Exact-in inverse is rounded up: amountIn such that floor(997/1000 in * outres/(inres+...)) >= amountOut.
    // Conservative binary search keeps integer execution honest without floating point.
    let lo = 1n, hi = this.collateralReserve + 1n;
    const maxHi = this.collateralReserve * 1_000_000n + 1n;
    for (;;) {
      let out = 0n;
      try { out = this.quoteSwap(hi, 'collateral'); } catch { out = 0n; }
      if (out >= amountOut) break;
      if (hi >= maxHi) return null;
      hi = hi * 2n > maxHi ? maxHi : hi * 2n;
    }
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      let out = 0n;
      try { out = this.quoteSwap(mid, 'collateral'); } catch { out = 0n; }
      if (out >= amountOut) hi = mid; else lo = mid + 1n;
    }
    try { return this.quoteSwap(lo, 'collateral') >= amountOut ? lo : null; } catch { return null; }
  }
}
