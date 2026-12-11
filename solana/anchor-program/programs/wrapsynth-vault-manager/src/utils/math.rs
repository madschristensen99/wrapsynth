/// Safe math helpers — all intermediate calculations use u128.
///
/// Threshold semantics: collateral lamports per 1e8 wsXMR. For 9-decimal WSOL,
/// 1_500_000_000 means 1.5 SOL per 1 wsXMR.
use crate::constants::*;
use crate::state::{MarketPool, Vault};

/// Compute actual debt from normalized debt and current global debt index.
pub fn get_actual_debt(normalized_debt: u64, global_debt_index: u64) -> u64 {
    ((normalized_debt as u128)
        .checked_mul(global_debt_index as u128)
        .unwrap_or(u128::MAX)
        / DEBT_INDEX_PRECISION as u128)
        .min(u64::MAX as u128) as u64
}

/// Ceiling division: normalized = ceil(actual * 1e18 / index)
pub fn normalize_debt(actual_amount: u64, global_debt_index: u64) -> u64 {
    let numerator = (actual_amount as u128)
        .checked_mul(DEBT_INDEX_PRECISION as u128)
        .unwrap_or(u128::MAX)
        .checked_add(global_debt_index as u128 - 1)
        .unwrap_or(u128::MAX);
    (numerator / global_debt_index as u128) as u64
}

/// Par settlement amount in collateral base units.
pub fn par_collateral(wsxmr_amount: u64, threshold: u128) -> u64 {
    // Fail closed on overflow: an unrepresentably large collateral requirement
    // must saturate, never collapse to zero and bypass coverage or lock checks.
    ((wsxmr_amount as u128).saturating_mul(threshold) / WSXMR_DECIMALS as u128)
        .min(u64::MAX as u128) as u64
}

/// Backwards-compatible internal alias used by older mint/burn/auction paths.
pub fn par_lamports(wsxmr_amount: u64, threshold: u128) -> u64 {
    par_collateral(wsxmr_amount, threshold)
}

/// Liquidation redemption payout capped at pro-rata backing. `redeemable`
/// must already exclude senior in-flight burn locks and, once an auction has
/// opened, be no greater than the collateral offered to bidders. The minimum
/// with nominal par is what prevents both premium redemptions and self-kick
/// drainage while preserving exact par when the vault is fully backed.
pub fn pro_rata_redemption_payout(
    wsxmr_amount: u64,
    actual_debt: u64,
    redeemable_collateral: u64,
    threshold: u128,
) -> u64 {
    if actual_debt == 0 {
        return 0;
    }
    let pro_rata = ((wsxmr_amount as u128).saturating_mul(redeemable_collateral as u128)
        / actual_debt as u128)
        .min(u64::MAX as u128) as u64;
    par_collateral(wsxmr_amount, threshold).min(pro_rata)
}

/// Collateral base units the vault must hold against wsXMR debt at `threshold`.
pub fn required_collateral(wsxmr_debt: u64, threshold: u128) -> u64 {
    par_collateral(wsxmr_debt, threshold)
}

/// Backwards-compatible internal alias.
pub fn required_lamports(wsxmr_debt: u64, threshold: u128) -> u64 {
    required_collateral(wsxmr_debt, threshold)
}

/// Par-value lock for mint key bonds and set_mint_ready: par × 110%.
pub fn par_lock_for(wsxmr_amount: u64, threshold: u128) -> u64 {
    // Saturating is deliberate fail-closed behavior: keys for economically
    // impossible mints require an impossible amount of collateral instead of no bond.
    (((wsxmr_amount as u128)
        .saturating_mul(threshold))
        .saturating_mul(MINT_LOCK_RATIO as u128)
        / WSXMR_DECIMALS as u128
        / RATIO_PRECISION as u128)
        .min(u64::MAX as u128) as u64
}

/// Idle free collateral in the vault escrow. Deployed collateral is explicitly
/// excluded because collateral_amount is the idle token balance in the deployed-vs-idle model.
pub fn free_collateral(v: &Vault) -> u64 {
    v.collateral_amount.saturating_sub(v.locked_collateral)
}

/// Nominal total collateral controlled by the vault before risk haircuts.
/// Used only for sizing bonds/incentives, never for solvency/coverage checks.
pub fn total_backing_nominal(v: &Vault) -> u64 {
    free_collateral(v).saturating_add(v.deployed_collateral)
}

/// Collateral amount represented by `shares` in a constant-product pool whose
/// price is `price` collateral base units per 1e8 wsXMR. Pool shares are sqrt
/// liquidity units, so the equilibrium collateral leg is shares×sqrt(price/1e8).
/// The rearranged denominator (sqrt(1e8)=10_000) avoids squaring large share values.
pub fn collateral_leg_value_at_price(shares: u128, price: u128) -> u64 {
    if shares == 0 || price == 0 {
        return 0;
    }
    shares
        .saturating_mul(integer_sqrt(price))
        .saturating_div(10_000)
        .min(u64::MAX as u128) as u64
}

/// Conservative backing value of the vault-owned collateral leg currently in
/// the market. User-owned wsXMR never counts. The composition is reconstructed
/// from invariant shares at the weakest fully-elapsed TWAP window rather than
/// from live reserves, so a same-transaction swap cannot inflate or shrink the
/// backing read used by withdrawal, kick, and mint-engagement gates. The value
/// remains capped at original deployed face and beta-haircut; accrued fees are
/// deliberately ignored as additional safety margin.
pub fn deployed_collateral_backing(pool: &MarketPool, v: &Vault) -> u64 {
    if pool.total_shares == 0 || v.co_lp_shares == 0 {
        return 0;
    }
    let mut price = u128::MAX;
    for window in pool.twap_windows {
        let (window_price, _) = crate::utils::market::sample_window(pool, window);
        if window_price == 0 {
            return 0;
        }
        price = price.min(window_price);
    }
    if price == u128::MAX {
        return 0;
    }
    let conservative_leg = collateral_leg_value_at_price(v.co_lp_shares, price)
        .min(v.deployed_collateral);
    ((conservative_leg as u128).saturating_mul(DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS as u128)
        / BPS_DENOMINATOR as u128) as u64
}

/// Total backing used by solvency-sensitive paths when the market account is
/// available: idle free collateral plus conservative current collateral-leg value.
pub fn total_backing_with_market(pool: &MarketPool, v: &Vault) -> u64 {
    free_collateral(v).saturating_add(deployed_collateral_backing(pool, v))
}

/// Static-mode deployed backing for kick/cure accounting. While the endogenous
/// oracle is disabled there is no sanctioned market price input: valuing the
/// co-LP leg at TWAP would make backing fall exactly when XMR weakens (the safe
/// direction for fixed-par static vaults) while never rising when XMR rallies.
/// Static mode therefore uses a fixed conservative haircut of original face.
fn static_deployed_collateral_backing(v: &Vault) -> u64 {
    ((v.deployed_collateral as u128).saturating_mul(DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS as u128)
        / BPS_DENOMINATOR as u128) as u64
}

/// Backing for kick/cure accounting. In-flight burn debt is still counted as an
/// obligation in those paths, so the collateral reserved for those same burns is
/// counted as backing. This makes opening a burn coverage-neutral instead of let-
/// ting a holder manufacture a kick without any LP action. Slash and settlement
/// outcomes can only preserve or improve this lower-bound coverage measure.
pub fn kick_backing(pool: &MarketPool, v: &Vault, oracle_active: bool) -> u64 {
    // Key the valuation mode on the fully evaluated risk engine, not merely the
    // governance flag. Oracle-enabled but floor-inactive markets must use the
    // same static face haircut as oracle-disabled beta mode.
    let deployed = if oracle_active {
        deployed_collateral_backing(pool, v)
    } else {
        static_deployed_collateral_backing(v)
    };
    free_collateral(v)
        .saturating_add(v.burn_locked_collateral.min(v.locked_collateral))
        .saturating_add(deployed)
}

/// Release the burn-reservation component of a vault lock. Saturating is
/// deliberate: liquidation resolution can already have cleared a legacy/in-flight
/// request, and accounting must fail closed rather than underflow.
pub fn release_burn_lock(v: &mut Vault, amount: u64) {
    v.burn_locked_collateral = v.burn_locked_collateral.saturating_sub(amount);
}

/// Legacy market-independent backing estimate. Do not use for solvency-critical
/// market paths; retained only for the unused offline mint-capacity helper.
pub fn total_backing(v: &Vault) -> u64 {
    let deployed_haircut = ((v.deployed_collateral as u128)
        .saturating_mul(DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS as u128)
        / BPS_DENOMINATOR as u128) as u64;
    free_collateral(v).saturating_add(deployed_haircut)
}

/// Coverage ratio: backing / (debt × threshold) × RATIO_PRECISION.
pub fn coverage_ratio(backing: u64, debt: u64, threshold: u128) -> u64 {
    let required = required_collateral(debt, threshold);
    if required == 0 {
        return u64::MAX;
    }
    ((backing as u128)
        .checked_mul(RATIO_PRECISION as u128)
        .unwrap_or(u128::MAX)
        / required as u128) as u64
}

/// Threshold-derived mint capacity, quote-capped.
pub fn mint_capacity(v: &Vault, global_debt_index: u64, coverage_threshold: u128) -> u64 {
    if !v.active {
        return 0;
    }
    if coverage_threshold < MIN_THRESHOLD_COLLATERAL {
        return 0;
    }
    let backing = total_backing(v);
    if backing == 0 {
        return 0;
    }
    let actual_debt = get_actual_debt(v.normalized_debt, global_debt_index);
    let headroom = (backing as u128)
        .checked_mul(WSXMR_DECIMALS as u128)
        .unwrap_or(0);
    let committed = coverage_threshold
        .checked_mul(
            (actual_debt as u128)
                .checked_add(v.pending_debt as u128)
                .unwrap_or(0),
        )
        .unwrap_or(u128::MAX);
    if headroom <= committed {
        return 0;
    }
    let denominator = coverage_threshold
        .checked_mul(RATIO_PRECISION as u128 + MINT_LOCK_RATIO as u128)
        .unwrap_or(u128::MAX);
    if denominator == 0 {
        return 0;
    }
    let capacity = ((headroom - committed)
        .checked_mul(RATIO_PRECISION as u128)
        .unwrap_or(0))
        / denominator;
    let mut cap = capacity.min(u64::MAX as u128) as u64;
    if v.max_mint_wsxmr > 0 && cap > v.max_mint_wsxmr {
        cap = v.max_mint_wsxmr;
    }
    cap
}

/// Integer square root (floor) for initial constant-product shares.
pub fn integer_sqrt(value: u128) -> u128 {
    if value < 2 {
        return value;
    }
    let mut x = value;
    let mut y = (value + 1) / 2;
    while y < x {
        x = y;
        y = (x + value / x) / 2;
    }
    x
}
