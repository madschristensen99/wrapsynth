// marketMath.js — JS mirror of the on-chain endogenous-market math in
// utils/market.rs and utils/math.rs. Keep these implementations byte-for-byte
// semantically identical to the Rust versions: the liquidator's kick detection
// and the frontend's capacity quotes must agree with what the program computes
// inside a transaction, or kicks are missed and the UI advertises impossible mints.
//
// Conventions: pool/vault are anchor-decoded accounts (camelCase, BN-ish values);
// everything is converted with toBig. Time is unix seconds.

const Q64 = 1n << 64n;
const WSXMR_UNIT = 100_000_000n;
const BPS_DENOMINATOR = 10_000n;
const DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS = 7_000n;
const RISK_BUCKET_COUNT = 32;

export const toBig = (x) => BigInt(x?.toString?.() ?? x ?? 0);

/// Floor integer square root, mirroring utils/math.rs integer_sqrt (Newton).
export function bigintSqrt(value) {
  let v = BigInt(value);
  if (v < 2n) return v;
  let x = v;
  let y = (v + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + v / x) / 2n;
  }
  return x;
}

/// Spot price in collateral base units per 1e8 wsXMR (utils/market.rs spot_price).
export function spotPriceRaw(pool) {
  const wsx = toBig(pool.wsxmrReserve);
  if (!wsx) return 0n;
  return toBig(pool.collateralReserve) * WSXMR_UNIT / wsx;
}

/// Time-weighted sample over one window, mirroring the FIXED utils/market.rs
/// sample_window: each bucket's integral is prorated by overlap / FILLED seconds
/// (not nominal bucket width — width-proration double-discounts the partial
/// newest bucket and biases the TWAP low, audit M2). `now` is the pool's
/// post-accrual lastUpdate, or an emulated current time for local evaluation.
export function sampleWindowTwap(pool, windowSec, now) {
  const width = Number(toBig(pool.bucketWidth));
  if (!windowSec || width <= 0) return [0n, 0n];
  if (now < Number(toBig(pool.createdAt)) + windowSec) return [0n, 0n];
  const target = now - windowSec;
  let priceInt = 0n;
  let invInt = 0n;
  for (const b of pool.buckets || []) {
    const idx = Number(toBig(b.index));
    if (idx <= 0) continue;
    const start = idx * width;
    const end = start + width;
    const os = Math.max(start, target);
    const oe = Math.min(end, now);
    if (oe <= os) continue;
    const overlap = BigInt(oe - os);
    const filled = toBig(b.filledSeconds);
    if (!filled) continue;
    priceInt += toBig(b.priceIntegral) * overlap / filled;
    invInt += toBig(b.inverseLiquidityIntegralQ64) * overlap / filled;
  }
  if (priceInt === 0n || invInt === 0n) return [0n, 0n];
  return [priceInt / BigInt(windowSec), (BigInt(windowSec) * Q64) / invInt];
}

/// JS mirror of utils/market.rs rate_limited_price_integral. Returns
/// [price×seconds integral, ending reference]. The 1bp/s clamp is the M2
/// anti-spike input control; without mirroring it, off-chain keepers and the UI
/// would price a manipulated accrual differently from the program.
export function rateLimitedPriceIntegral(reference, target, elapsedSeconds) {
  reference = toBig(reference);
  target = toBig(target);
  const elapsed = BigInt(elapsedSeconds);
  if (!elapsed) return [0n, reference];
  if (!reference || reference === target) return [target * elapsed, target];
  const rate = reference * 1n / BPS_DENOMINATOR; // ORACLE_MAX_PRICE_CHANGE_BPS_PER_SECOND = 1
  if (!rate) return [reference * elapsed, reference];
  const up = target > reference;
  const diff = up ? target - reference : reference - target;
  const maxMove = rate * elapsed;
  if (diff >= maxMove) {
    const end = up ? reference + maxMove : reference - maxMove;
    return [(reference + end) * elapsed / 2n, end];
  }
  const triangle = diff * diff / (rate * 2n || 1n);
  const flat = target * elapsed;
  return [up ? flat - triangle : flat + triangle, target];
}

/// Emulate accrue_market() locally against wall-clock `now`, returning a shallow
/// pool copy with updated buckets/lastUpdate. Used because the on-chain accrual
/// inside a transaction sees the transaction clock, while the cached account
/// only advances when instructions touch the pool. Mirrors the L4 skip-forward:
/// after long gaps only the newest 31 bucket-widths are walked.
export function accruePoolLocal(pool, now) {
  const width = Number(toBig(pool.bucketWidth));
  const last = Number(toBig(pool.lastUpdate));
  const buckets = (pool.buckets || []).map((b) => ({
    index: Number(toBig(b.index)),
    priceIntegral: toBig(b.priceIntegral),
    inverseLiquidityIntegralQ64: toBig(b.inverseLiquidityIntegralQ64),
    filledSeconds: Number(toBig(b.filledSeconds)),
  }));
  const out = { ...pool, buckets, lastUpdate: Math.max(last, now) };
  if (!(width > 0) || now <= last) return out;

  const price = spotPriceRaw(pool);
  const shares = toBig(pool.totalShares);
  const empty = !shares || !toBig(pool.collateralReserve) || !toBig(pool.wsxmrReserve);
  const elapsedTotal = BigInt(Math.max(0, now - last));
  let oracleInputPrice = price;
  if (!empty && price > 0n) {
    const [clampedIntegral, endingReference] = rateLimitedPriceIntegral(
      pool.oraclePriceReference,
      price,
      elapsedTotal,
    );
    out.oraclePriceReference = endingReference;
    oracleInputPrice = clampedIntegral / (elapsedTotal || 1n);
  }

  let ts = last;
  const usefulSpan = width * (RISK_BUCKET_COUNT - 1);
  if (now - ts > usefulSpan) ts = now - usefulSpan;

  while (ts < now) {
    const idx = Math.floor(ts / width);
    const bucketEnd = (idx + 1) * width;
    const step = Math.min(now - ts, bucketEnd - ts);
    if (step <= 0) break;
    const bucket = buckets[((idx % RISK_BUCKET_COUNT) + RISK_BUCKET_COUNT) % RISK_BUCKET_COUNT];
    if (bucket.index !== idx) {
      bucket.index = idx;
      bucket.priceIntegral = 0n;
      bucket.inverseLiquidityIntegralQ64 = 0n;
      bucket.filledSeconds = 0;
    }
    if (!empty && price > 0n) {
      bucket.priceIntegral += oracleInputPrice * BigInt(step);
      bucket.inverseLiquidityIntegralQ64 += (BigInt(step) * Q64) / (shares || 1n);
    } else {
      // Empty-book time saturates inverse liquidity so it can never activate.
      bucket.inverseLiquidityIntegralQ64 += BigInt(step) * ((1n << 64n) - 1n);
    }
    bucket.filledSeconds += step;
    ts += step;
  }
  return out;
}

/// Minimum TWAP price across all configured windows. Returns 0n when any window
/// is unavailable — the fail-closed oracle-inactive signal shared by every gate.
export function minWindowPrice(pool, now) {
  const windows = (pool.twapWindows || []).map((w) => Number(toBig(w)));
  if (!windows.length) return 0n;
  let min = null;
  for (const w of windows) {
    const [price] = sampleWindowTwap(pool, w, now);
    if (price === 0n) return 0n;
    if (min === null || price < min) min = price;
  }
  return min ?? 0n;
}

/// Collateral leg value of `shares` at `price`, mirroring
/// utils/math.rs collateral_leg_value_at_price: shares x sqrt(price) / 10000.
export function collateralLegValueAtPrice(shares, price) {
  shares = toBig(shares);
  price = toBig(price);
  if (!shares || !price) return 0n;
  return shares * bigintSqrt(price) / 10_000n;
}

/// Mirror of utils/math.rs deployed_collateral_backing: the vault's collateral
/// leg is reconstructed from invariant shares at the weakest fully-elapsed TWAP
/// window — NEVER from live reserves — capped at original deployed face and
/// beta-haircut to 70%. Fails closed (0) while any oracle window is unavailable.
/// `pool` must already be accrued to the evaluation time (see accruePoolLocal).
export function deployedBackingTwap(pool, vault, now) {
  if (!toBig(pool.totalShares) || !toBig(vault.coLpShares)) return 0n;
  const price = minWindowPrice(pool, now);
  if (!price) return 0n;
  const leg = collateralLegValueAtPrice(toBig(vault.coLpShares), price);
  const face = toBig(vault.deployedCollateral);
  const conservative = leg < face ? leg : face;
  return conservative * DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS / BPS_DENOMINATOR;
}

export const STATIC_LIQUIDATION_BPS = 8_000n;

/// Mirror of utils/math.rs kick_backing: idle free collateral plus the exact
/// collateral reserve of in-flight burns (their debt remains in obligations)
/// plus deployed co-LP backing. Static mode uses fixed face haircut because the
/// oracle-disabled deployment has no sanctioned market price input; oracle-active
/// mode uses the conservative TWAP reconstruction.
export function kickBacking(pool, vault, now, oracleActive) {
  const free = toBig(vault.collateralAmount) - toBig(vault.lockedCollateral);
  const burnLock = toBig(vault.burnLockedCollateral) < toBig(vault.lockedCollateral)
    ? toBig(vault.burnLockedCollateral)
    : toBig(vault.lockedCollateral);
  // L2 mirror: key valuation on the fully evaluated risk engine being ACTIVE,
  // not merely governance-enabled. Enabled-but-floor-inactive uses static face.
  const deployed = oracleActive
    ? deployedBackingTwap(pool, vault, now)
    : toBig(vault.deployedCollateral) * DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS / BPS_DENOMINATOR;
  return free + burnLock + deployed;
}

/// Static-mode liquidation threshold: 80% of the vault's declared par terms.
export function staticLiquidationThreshold(declaredThreshold) {
  return toBig(declaredThreshold) * STATIC_LIQUIDATION_BPS / BPS_DENOMINATOR;
}

export const marketMathConstants = {
  Q64,
  WSXMR_UNIT,
  BPS_DENOMINATOR,
  DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS,
  RISK_BUCKET_COUNT,
  STATIC_LIQUIDATION_BPS,
};
