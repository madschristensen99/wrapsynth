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

fn rate_limited_price_end(reference: u128, target: u128, elapsed_seconds: u64) -> u128 {
    if elapsed_seconds == 0 {
        return reference;
    }
    if reference == 0 || reference == target {
        return target;
    }
    let rate = reference
        .saturating_mul(ORACLE_MAX_PRICE_CHANGE_BPS_PER_SECOND as u128)
        / BPS_DENOMINATOR as u128;
    if rate == 0 {
        return reference;
    }
    let up = target > reference;
    let diff = if up { target - reference } else { reference - target };
    let max_move = rate.saturating_mul(elapsed_seconds as u128);
    if diff >= max_move {
        if up {
            reference.saturating_add(max_move)
        } else {
            reference.saturating_sub(max_move)
        }
    } else {
        target
    }
}

/// Integral of the rate-limited oracle-input price path over `[0, t_seconds]`.
/// Splitting the integral at bucket boundaries preserves the same single-path
/// rate limit; recomputing the limiter per bucket would compound the clamp.
pub(crate) fn rate_limited_price_integral_upto(
    reference: u128,
    target: u128,
    elapsed_seconds: u64,
    t_seconds: u64,
) -> u128 {
    if elapsed_seconds == 0 || t_seconds == 0 {
        return 0;
    }
    let elapsed = elapsed_seconds as u128;
    let t = (t_seconds as u128).min(elapsed);
    if reference == 0 || reference == target {
        return target.saturating_mul(t);
    }
    let rate = reference
        .saturating_mul(ORACLE_MAX_PRICE_CHANGE_BPS_PER_SECOND as u128)
        / BPS_DENOMINATOR as u128;
    if rate == 0 {
        return reference.saturating_mul(t);
    }
    let up = target > reference;
    let diff = if up { target - reference } else { reference - target };

    // While t*rate <= diff the path is still on the initial linear ramp.
    if t.saturating_mul(rate) <= diff {
        let ramp = rate.saturating_mul(t).saturating_mul(t) / 2;
        let base = reference.saturating_mul(t);
        return if up {
            base.saturating_add(ramp)
        } else {
            base.saturating_sub(ramp)
        };
    }

    // After the target is reached the path is flat; relative to a flat target
    // integral only the triangular catch-up area differs. Saturating extreme
    // values fails closed rather than wrapping.
    let triangle = diff
        .saturating_mul(diff)
        / rate.saturating_mul(2).max(1);
    let flat = target.saturating_mul(t);
    if up {
        flat.saturating_sub(triangle)
    } else {
        flat.saturating_add(triangle)
    }
}

/// Integral and endpoint of a linearly rate-limited oracle-input price path.
/// `reference` is the previously accepted input price and `target` is the raw
/// pool price held constant over `elapsed_seconds`. Returns
/// (price×seconds integral, ending reference). The path is linear with a maximum
/// rate proportional to the starting reference; this avoids per-second iteration
/// in BPF while bounding short spikes to a tiny fraction of the interval.
pub(crate) fn rate_limited_price_integral(
    reference: u128,
    target: u128,
    elapsed_seconds: u64,
) -> (u128, u128) {
    if elapsed_seconds == 0 {
        return (0, reference);
    }
    (
        rate_limited_price_integral_upto(reference, target, elapsed_seconds, elapsed_seconds),
        rate_limited_price_end(reference, target, elapsed_seconds),
    )
}

/// Accrue the unchanged pre-transition state into fixed-width buckets.
/// Callers MUST invoke this before every reserve/share mutation. The loop is
/// exact: state is constant between instructions, so elapsed time can be split
/// across historical buckets even when no crank transaction occurred.
pub fn accrue_market(pool: &mut MarketPool) -> Result<()> {
    accrue_market_at(pool, Clock::get()?.unix_timestamp)
}

pub(crate) fn accrue_market_at(pool: &mut MarketPool, now: i64) -> Result<()> {
    if pool.bucket_width <= 0 {
        return err!(WrapSynthError::InvalidMarketPool);
    }
    if now <= pool.last_update {
        return Ok(());
    }

    let price = spot_price(pool);
    let shares = pool.total_shares;
    let empty_or_one_sided = shares == 0 || pool.collateral_reserve == 0 || pool.wsxmr_reserve == 0;
    let elapsed_total = now.saturating_sub(pool.last_update) as u64;
    let width = pool.bucket_width;
    let mut ts = pool.last_update;

    // Only the newest ring contents can ever be sampled. After a long gap,
    // skip directly to the newest 31 bucket-widths instead of walking every
    // historical bucket; older buckets would be overwritten anyway and walking
    // them can exhaust the BPF compute budget.
    let useful_span = width.saturating_mul((crate::state::RISK_BUCKET_COUNT as i64) - 1);
    if now.saturating_sub(ts) > useful_span {
        ts = now.saturating_sub(useful_span);
    }

    let path_active = !empty_or_one_sided && price > 0;
    let reference = pool.oracle_price_reference;
    let ending_reference = if path_active {
        rate_limited_price_end(reference, price, elapsed_total)
    } else {
        reference
    };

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
            bucket.filled_seconds = 0;
        }

        if path_active {
            // Integrate the same rate-limited path over this bucket's absolute
            // offset from last_update. Using one whole-gap average here erased
            // the short/medium/long window distinction after inactive periods.
            let start_offset = ts.saturating_sub(pool.last_update) as u64;
            let end_offset = start_offset.saturating_add(step as u64);
            let integral_end = rate_limited_price_integral_upto(
                reference,
                price,
                elapsed_total,
                end_offset,
            );
            let integral_start = rate_limited_price_integral_upto(
                reference,
                price,
                elapsed_total,
                start_offset,
            );
            bucket.price_integral = bucket
                .price_integral
                .saturating_add(integral_end.saturating_sub(integral_start));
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

        bucket.filled_seconds = bucket.filled_seconds.saturating_add(step as u32);
        ts = ts.saturating_add(step);
    }

    if path_active {
        pool.oracle_price_reference = ending_reference;
    }
    pool.last_update = now;
    Ok(())
}

/// Sample one fully elapsed window. Returns (time-weighted arithmetic price,
/// time-weighted harmonic liquidity). Bucket-boundary integrals are prorated;
/// boundary error is bounded to one bucket on each side, and bucket width is
/// configured as long_window/31 so the 32-bucket ring covers the longest window.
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
        let filled = bucket.filled_seconds as u128;
        if filled == 0 {
            continue;
        }
        // Prorate against the time actually accrued in the bucket, not the
        // nominal bucket width. In particular the newest bucket is normally
        // partial; using width here double-discounts it and biases TWAPs low.
        price_integral =
            price_integral.saturating_add(bucket.price_integral.saturating_mul(overlap) / filled);
        inv_integral = inv_integral.saturating_add(
            bucket
                .inverse_liquidity_integral_q64
                .saturating_mul(overlap)
                / filled,
        );
    }

    if price_integral == 0 || inv_integral == 0 {
        return (0, 0);
    }
    let price = price_integral / window as u128;
    let liquidity = (window as u128).saturating_mul(Q64) / inv_integral;
    (price, liquidity)
}

/// Price (collateral base units per 1e8 wsXMR) for settling a burn out of vault
/// collateral, read only from the program-owned AMM's own history. It is the lowest
/// of the short/medium/long time-weighted averages, so moving it up means holding
/// the pool up for the whole long window. `None` when any window has not fully
/// elapsed or overlaps meaningful empty-pool time. Independent of `oracle_enabled`:
/// that flag governs mint/liquidation terms, not this exit.
pub fn amm_settlement_price(pool: &mut MarketPool) -> Result<Option<u128>> {
    accrue_market(pool)?;
    let mut lowest = u128::MAX;
    for window in pool.twap_windows {
        let (price, liquidity) = sample_window(pool, window);
        if price == 0 || liquidity < MIN_POOL_SHARES {
            return Ok(None);
        }
        lowest = lowest.min(price);
    }
    Ok(Some(lowest))
}

/// Shared anti-sandwich evaluation. The pool must already be accrued to the
/// current transaction clock. Empty bootstrap liquidity is allowed because there
/// is no market price to band. `require_mature_history` is strict for user
/// fulfillment: the short window must be fully elapsed and continuously liquid
/// enough that empty-book time cannot silently zero the price integral. Direct
/// LP-only opens use the lax form so first bootstrap liquidity can exist at all,
/// but once meaningful history exists they are held to the same band.
fn colp_spot_twap_band_impl(
    pool: &MarketPool,
    current_slot: u64,
    require_mature_history: bool,
) -> bool {
    if pool.collateral_reserve == 0 || pool.wsxmr_reserve == 0 {
        return true;
    }
    if pool.last_swap_slot == current_slot {
        return false;
    }
    let (short_price, short_liquidity) = sample_window(pool, pool.twap_windows[0]);
    let mature = short_price > 0 && short_liquidity >= MIN_POOL_SHARES;
    if !mature {
        return !require_mature_history;
    }
    let spot = spot_price(pool);
    let upper = short_price
        .saturating_mul(BPS_DENOMINATOR as u128 + COLP_SPOT_TWAP_MAX_DEVIATION_BPS as u128)
        / BPS_DENOMINATOR as u128;
    let lower = short_price
        .saturating_mul(BPS_DENOMINATOR as u128 - COLP_SPOT_TWAP_MAX_DEVIATION_BPS as u128)
        / BPS_DENOMINATOR as u128;
    spot <= upper && spot >= lower
}

/// Strict user-facing co-LP fulfillment gate.
pub fn colp_spot_twap_band_ok(pool: &MarketPool, current_slot: u64) -> bool {
    colp_spot_twap_band_impl(pool, current_slot, true)
}

/// Bootstrap-aware LP direct-open gate. Direct opens are LP-only and cannot
/// victimize a third-party requester, but they still may not compose with a
/// same-slot swap or violate the band once mature history exists.
pub fn colp_direct_open_spot_twap_band_ok(pool: &MarketPool, current_slot: u64) -> bool {
    colp_spot_twap_band_impl(pool, current_slot, false)
}

/// Read the multi-window endogenous market-risk snapshot. The mutating accrual
/// is intentional: consumers always price the state as of the current clock,
/// not a stale keeper cache. If any window, liquidity floor, or depth floor is
/// unavailable the oracle fails closed and callers use conservative static terms.
pub fn endogenous_risk(pool: &mut MarketPool) -> Result<EndogenousRisk> {
    accrue_market(pool)?;
    let mut r = EndogenousRisk::default();
    // Governance must explicitly opt the deployment into endogenous pricing.
    // Otherwise even a perfectly formed market remains an input of record only;
    // Sybil vaults cannot activate it and switch off static-beta protections.
    if pool.oracle_enabled == 0 {
        return Ok(r);
    }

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

    // Circularity guard: activation requires meaningful risk-weighted external
    // participation. LP self-opens receive zero credit; user co-LP positions are
    // discounted because the vault still supplies the collateral leg. This avoids
    // the circular case where vaults bootstrap the very oracle that rates them.
    let required_external_credit = pool
        .total_shares
        .saturating_mul(ORACLE_MIN_EXTERNAL_CREDIT_BPS as u128)
        / BPS_DENOMINATOR as u128;
    if pool.external_colp_credit < required_external_credit {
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

/// Effective coverage threshold plus the risk snapshot used to derive it.
/// LP quotes are a floor for their own terms; an active endogenous market can
/// only make terms stricter.
pub fn coverage_threshold_with_risk(
    pool: &mut MarketPool,
    vault: &Vault,
) -> Result<(u128, EndogenousRisk)> {
    let declared = vault.threshold_lamports_per_wsxmr;
    let risk = endogenous_risk(pool)?;
    if risk.active && risk.mint_threshold > declared {
        Ok((risk.mint_threshold, risk))
    } else {
        Ok((declared, risk))
    }
}

/// Effective coverage threshold for new risk.
pub fn coverage_threshold(pool: &mut MarketPool, vault: &Vault) -> Result<u128> {
    Ok(coverage_threshold_with_risk(pool, vault)?.0)
}

/// Enforce the deployment-governed bootstrap debt cap. The cap is a
/// total-exposure cap: actual debt plus all unresolved mint reservations plus
/// the new request. It binds in both static and oracle-active modes; enabling
/// the oracle changes pricing/liquidation inputs but must never silently remove
/// the capped-beta exposure limit. Zero disables minting entirely until the
/// authority completes the timelocked cap increase.
pub fn enforce_bootstrap_debt_caps(
    _risk: &EndogenousRisk,
    pool: &MarketPool,
    global_total_debt: u64,
    vault_total_debt: u64,
    additional_debt: u64,
) -> Result<()> {
    require!(
        pool.bootstrap_debt_cap > 0 && pool.bootstrap_vault_debt_cap > 0,
        WrapSynthError::BootstrapDebtCapExceeded
    );
    let global_exposure = (global_total_debt as u128)
        .checked_add(pool.pending_mint_debt as u128)
        .and_then(|v| v.checked_add(additional_debt as u128))
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(
        global_exposure <= pool.bootstrap_debt_cap as u128,
        WrapSynthError::BootstrapDebtCapExceeded
    );
    let vault_exposure = (vault_total_debt as u128)
        .checked_add(additional_debt as u128)
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(
        vault_exposure <= pool.bootstrap_vault_debt_cap as u128,
        WrapSynthError::BootstrapDebtCapExceeded
    );
    Ok(())
}

/// Market-priced liquidation coverage. Idle collateral counts in full, collateral
/// reserved for in-flight burns is added back because burn debt remains in the
/// liquidation obligations, and only the vault-owned collateral leg of co-LP
/// counts, conservatively haircut; user-owned wsXMR never nets against debt or
/// counts as backing.
pub fn market_liquidation_coverage_ok(
    pool: &MarketPool,
    vault: &Vault,
    obligations: u64,
    liquidation_threshold: u128,
    oracle_active: bool,
) -> bool {
    let backing = crate::utils::math::kick_backing(pool, vault, oracle_active);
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

/// Input-token amount retained by the constant-product curve as a fee. Because
/// `swap_quote` floors the effective input, the retained amount is exactly
/// `amount_in - floor(amount_in * 997 / 1000)`; this intentionally includes
/// integer-rounding dust so reserves and the fee index cannot diverge.
pub fn input_fee_amount(amount_in: u64) -> Result<u64> {
    let effective_in = (amount_in as u128)
        .checked_mul(SWAP_FEE_NUMERATOR)
        .ok_or(WrapSynthError::MathOverflow)?
        / SWAP_FEE_DENOMINATOR;
    let fee = (amount_in as u128)
        .checked_sub(effective_in)
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(fee <= u64::MAX as u128, WrapSynthError::MathOverflow);
    Ok(fee as u64)
}

/// Accrue input-token fees pro-rata across shares outstanding at swap time.
/// Fees physically remain inside pool reserves; this index is the ownership
/// ledger that prevents reserve-principal withdrawals from double-counting them.
pub fn increment_fee_index(index: &mut u128, fee_amount: u64, total_shares: u128) -> Result<()> {
    if fee_amount == 0 {
        return Ok(());
    }
    require!(total_shares > 0, WrapSynthError::MarketNotActive);
    let delta = (fee_amount as u128)
        .checked_mul(FEE_INDEX_PRECISION)
        .ok_or(WrapSynthError::MathOverflow)?
        / total_shares;
    *index = index
        .checked_add(delta)
        .ok_or(WrapSynthError::MathOverflow)?;
    Ok(())
}

/// Fee entitlement earned by one position between its checkpoint and the
/// current cumulative market index, floored to token base units.
pub fn position_fee_entitlement(
    liquidity: u128,
    checkpoint: u128,
    current_index: u128,
) -> Result<u64> {
    let delta = current_index
        .checked_sub(checkpoint)
        .ok_or(WrapSynthError::MathOverflow)?;
    let amount = liquidity
        .checked_mul(delta)
        .ok_or(WrapSynthError::MathOverflow)?
        / FEE_INDEX_PRECISION;
    require!(amount <= u64::MAX as u128, WrapSynthError::MathOverflow);
    Ok(amount as u64)
}
