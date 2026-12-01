use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::{MarketPool, Vault};

const Q64: u128 = 1u128 << 64;

#[derive(Clone, Copy, Debug, Default)]
pub struct EndogenousRisk {
    pub active: bool,
    pub short_price: u128,
    pub medium_price: u128,
    pub long_price: u128,
    pub mint_threshold: u128,
    pub liquidation_threshold: u128,
    pub harmonic_liquidity: u128,
}

/// Spot price in collateral base units per 1e8 wsXMR. Because both amounts are
/// raw base units, multiplying the collateral leg by 1e8 is the exact decimal
/// normalization for an 8-decimal wsXMR unit.
pub fn spot_price(pool: &MarketPool) -> u128 {
    if pool.wsxmr_reserve == 0 {
        return 0;
    }
    (pool.collateral_reserve as u128).saturating_mul(WSXMR_DECIMALS as u128)
        / pool.wsxmr_reserve as u128
}

/// Accrue the unchanged pre-transition state into fixed-width buckets.
/// Callers MUST invoke this before every reserve/share mutation. The loop is
/// exact: state is constant between instructions, so elapsed time can be split
/// across historical buckets even when no crank transaction occurred.
pub fn accrue_market(pool: &mut MarketPool) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    if pool.bucket_width <= 0 {
        return err!(WrapSynthError::InvalidMarketPool);
    }
    if now <= pool.last_update {
        return Ok(());
    }

    let price = spot_price(pool);
    let shares = pool.total_shares;
    let empty_or_one_sided = shares == 0 || pool.collateral_reserve == 0 || pool.wsxmr_reserve == 0;
    let width = pool.bucket_width;
    let mut ts = pool.last_update;

    while ts < now {
        let idx = ts.div_euclid(width);
        let bucket_end = idx.saturating_add(1).saturating_mul(width);
        let step = (now - ts).min(bucket_end - ts);
        if step <= 0 {
            break;
        }

        let slot = (idx as usize) % crate::state::RISK_BUCKET_COUNT;
        let bucket = &mut pool.buckets[slot];
        if bucket.index != idx {
            bucket.index = idx;
            bucket.price_integral = 0;
            bucket.inverse_liquidity_integral_q64 = 0;
        }

        if !empty_or_one_sided && price > 0 {
            bucket.price_integral = bucket
                .price_integral
                .saturating_add(price.saturating_mul(step as u128));
            let inv = (step as u128).saturating_mul(Q64) / shares.max(1);
            bucket.inverse_liquidity_integral_q64 =
                bucket.inverse_liquidity_integral_q64.saturating_add(inv);
        } else {
            // Empty-book time is not neutral: it must prevent activation. Saturate
            // inverse liquidity so any overlapping empty interval drives harmonic
            // liquidity toward zero instead of being silently ignored.
            bucket.inverse_liquidity_integral_q64 = bucket
                .inverse_liquidity_integral_q64
                .saturating_add((step as u128).saturating_mul(u64::MAX as u128));
        }

        ts = ts.saturating_add(step);
    }

    pool.last_update = now;
    Ok(())
}

/// Sample one fully elapsed window. Returns (time-weighted arithmetic price,
/// time-weighted harmonic liquidity). Bucket-boundary integrals are prorated;
/// boundary error is bounded to one bucket on each side, and bucket width is
/// configured as long_window/128 so the effect is small and short-lived.
pub fn sample_window(pool: &MarketPool, window: u32) -> (u128, u128) {
    if window == 0 || pool.bucket_width <= 0 {
        return (0, 0);
    }
    let now = pool.last_update;
    let window_i = window as i64;
    if now < pool.created_at.saturating_add(window_i) {
        return (0, 0);
    }
    let target = now - window_i;
    let width = pool.bucket_width;
    let mut price_integral = 0u128;
    let mut inv_integral = 0u128;

    for bucket in pool.buckets.iter() {
        if bucket.index <= 0 {
            continue;
        }
        let start = bucket.index.saturating_mul(width);
        let end = start.saturating_add(width);
        let overlap_start = start.max(target);
        let overlap_end = end.min(now);
        if overlap_end <= overlap_start {
            continue;
        }
        let overlap = (overlap_end - overlap_start) as u128;
        let width_u = width as u128;
        price_integral =
            price_integral.saturating_add(bucket.price_integral.saturating_mul(overlap) / width_u);
        inv_integral = inv_integral.saturating_add(
            bucket
                .inverse_liquidity_integral_q64
                .saturating_mul(overlap)
                / width_u,
        );
    }

    if price_integral == 0 || inv_integral == 0 {
        return (0, 0);
    }
    let price = price_integral / window as u128;
    let liquidity = (window as u128).saturating_mul(Q64) / inv_integral;
    (price, liquidity)
}

/// Read the multi-window endogenous market-risk snapshot. The mutating accrual
/// is intentional: consumers always price the state as of the current clock,
/// not a stale keeper cache. If any window, liquidity floor, or depth floor is
/// unavailable the oracle fails closed and callers use conservative static terms.
pub fn endogenous_risk(pool: &mut MarketPool) -> Result<EndogenousRisk> {
    accrue_market(pool)?;
    let mut r = EndogenousRisk::default();

    let (short_price, short_liq) = sample_window(pool, pool.twap_windows[0]);
    let (medium_price, medium_liq) = sample_window(pool, pool.twap_windows[1]);
    let (long_price, long_liq) = sample_window(pool, pool.twap_windows[2]);
    if short_price == 0 || medium_price == 0 || long_price == 0 {
        return Ok(r);
    }
    if short_liq == 0 || medium_liq == 0 || long_liq == 0 {
        return Ok(r);
    }

    let mut min_liquidity = short_liq.min(medium_liq).min(long_liq);
    // Current liquidity caps stale history: liquidity withdrawn before this read
    // cannot continue activating the engine through old buckets.
    min_liquidity = min_liquidity.min(pool.total_shares);
    if min_liquidity < pool.min_liquidity || min_liquidity < MIN_POOL_SHARES {
        return Ok(r);
    }

    let max_price = short_price.max(medium_price).max(long_price);
    let min_price = short_price.min(medium_price).min(long_price);

    if pool.min_depth_value > 0 {
        let wsxmr_value =
            (pool.wsxmr_reserve as u128).saturating_mul(min_price) / WSXMR_DECIMALS as u128;
        let depth = (pool.collateral_reserve as u128).saturating_add(wsxmr_value);
        if depth < pool.min_depth_value as u128 {
            return Ok(r);
        }
    }

    r.active = true;
    r.short_price = short_price;
    r.medium_price = medium_price;
    r.long_price = long_price;
    r.harmonic_liquidity = min_liquidity;
    r.mint_threshold = max_price
        .saturating_mul(ENDOGENOUS_MINT_RATIO as u128)
        .saturating_add((RATIO_PRECISION - 1) as u128)
        / RATIO_PRECISION as u128;
    r.liquidation_threshold =
        min_price.saturating_mul(ENDOGENOUS_LIQUIDATION_RATIO as u128) / RATIO_PRECISION as u128;
    if r.mint_threshold < MIN_THRESHOLD_COLLATERAL {
        r.mint_threshold = MIN_THRESHOLD_COLLATERAL;
    }
    if r.liquidation_threshold == 0 {
        r.liquidation_threshold = 1;
    }
    Ok(r)
}

/// Effective coverage threshold for new risk. LP quotes are a floor for their
/// own terms; an active endogenous market can only make terms stricter.
pub fn coverage_threshold(pool: &mut MarketPool, vault: &Vault) -> Result<u128> {
    let declared = vault.threshold_lamports_per_wsxmr;
    let risk = endogenous_risk(pool)?;
    if risk.active && risk.mint_threshold > declared {
        Ok(risk.mint_threshold)
    } else {
        Ok(declared)
    }
}

/// Market-priced liquidation coverage. Idle free collateral and deployed
/// collateral both count at face value; user-owned wsXMR in co-LP never nets
/// against debt before an unwind actually burns the vault share.
pub fn market_liquidation_coverage_ok(
    vault: &Vault,
    obligations: u64,
    liquidation_threshold: u128,
) -> bool {
    let backing = crate::utils::math::total_backing(vault);
    backing >= crate::utils::math::required_collateral(obligations, liquidation_threshold)
}

/// Exact pool-proportional collateral required for a wsXMR liquidity leg,
/// rounded up. On an empty pool the caller-supplied bootstrap ratio is used.
pub fn proportional_collateral(pool: &MarketPool, wsxmr_amount: u64) -> Result<u64> {
    if pool.wsxmr_reserve == 0 {
        return Ok(0);
    }
    let required = (wsxmr_amount as u128)
        .checked_mul(pool.collateral_reserve as u128)
        .ok_or(WrapSynthError::MathOverflow)?
        .checked_add(pool.wsxmr_reserve as u128 - 1)
        .ok_or(WrapSynthError::MathOverflow)?
        / pool.wsxmr_reserve as u128;
    require!(required <= u64::MAX as u128, WrapSynthError::MathOverflow);
    Ok(required as u64)
}

/// Shares minted for a balanced deposit. The initial deposit uses integer
/// sqrt(collateral×wsxmr); later deposits are proportional.
pub fn shares_for_deposit(
    pool: &MarketPool,
    collateral_amount: u64,
    wsxmr_amount: u64,
) -> Result<u128> {
    if pool.total_shares == 0 {
        let product = (collateral_amount as u128)
            .checked_mul(wsxmr_amount as u128)
            .ok_or(WrapSynthError::MathOverflow)?;
        return Ok(crate::utils::math::integer_sqrt(product));
    }
    let cshares = (collateral_amount as u128)
        .checked_mul(pool.total_shares)
        .ok_or(WrapSynthError::MathOverflow)?
        / pool.collateral_reserve as u128;
    let wshares = (wsxmr_amount as u128)
        .checked_mul(pool.total_shares)
        .ok_or(WrapSynthError::MathOverflow)?
        / pool.wsxmr_reserve as u128;
    Ok(cshares.min(wshares))
}

/// Constant-product exact-in quote with the fee retained in the pool.
pub fn swap_quote(amount_in: u64, reserve_in: u64, reserve_out: u64) -> Result<u64> {
    require!(amount_in > 0, WrapSynthError::ZeroAmount);
    require!(
        reserve_in > 0 && reserve_out > 0,
        WrapSynthError::MarketNotActive
    );
    let effective_in = (amount_in as u128)
        .checked_mul(SWAP_FEE_NUMERATOR)
        .ok_or(WrapSynthError::MathOverflow)?
        / SWAP_FEE_DENOMINATOR;
    require!(effective_in > 0, WrapSynthError::ZeroAmount);
    let numerator = effective_in
        .checked_mul(reserve_out as u128)
        .ok_or(WrapSynthError::MathOverflow)?;
    let denominator = (reserve_in as u128)
        .checked_add(effective_in)
        .ok_or(WrapSynthError::MathOverflow)?;
    let out = numerator / denominator;
    require!(
        out > 0 && out <= u64::MAX as u128,
        WrapSynthError::ZeroAmount
    );
    Ok(out as u64)
}
