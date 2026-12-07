/// Safe math helpers — all intermediate calculations use u128.
///
/// Threshold semantics: collateral base units per 1e8 wsXMR. For the devnet
/// USDC substitute, 420_000_000 means 420 collateral units per 1 wsXMR.
use crate::constants::*;
use crate::state::{MarketPool, Vault};

/// Compute actual debt from normalized debt and current global debt index.
pub fn get_actual_debt(normalized_debt: u64, global_debt_index: u64) -> u64 {
    ((normalized_debt as u128)
        .checked_mul(global_debt_index as u128)
        .unwrap_or(0)
        / DEBT_INDEX_PRECISION as u128) as u64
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
    ((wsxmr_amount as u128).checked_mul(threshold).unwrap_or(0) / WSXMR_DECIMALS as u128)
        .min(u64::MAX as u128) as u64
}

/// Backwards-compatible internal alias used by older mint/burn/auction paths.
pub fn par_lamports(wsxmr_amount: u64, threshold: u128) -> u64 {
    par_collateral(wsxmr_amount, threshold)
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
    (((wsxmr_amount as u128)
        .checked_mul(threshold)
        .unwrap_or(0)
        .checked_mul(MINT_LOCK_RATIO as u128)
        .unwrap_or(0))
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

/// Conservative backing value of the vault-owned collateral leg currently in
/// the market. User-owned wsXMR never counts. The calculation starts from
/// principal-only reserves (gross reserves less unclaimed input fees), takes
/// the vault's current pro-rata collateral leg, caps that at original deployed
/// face so collateral appreciation is not relied upon, and then applies the
/// beta haircut for market/rounding risk.
pub fn deployed_collateral_backing(pool: &MarketPool, v: &Vault) -> u64 {
    if pool.total_shares == 0 || v.co_lp_shares == 0 {
        return 0;
    }
    let principal_reserve = pool
        .collateral_reserve
        .saturating_sub(pool.collateral_fees_unclaimed);
    let current_leg = ((principal_reserve as u128).saturating_mul(v.co_lp_shares)
        / pool.total_shares)
        .min(u64::MAX as u128) as u64;
    let conservative_leg = current_leg.min(v.deployed_collateral);
    ((conservative_leg as u128).saturating_mul(DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS as u128)
        / BPS_DENOMINATOR as u128) as u64
}

/// Total backing used by solvency-sensitive paths when the market account is
/// available: idle free collateral plus conservative current collateral-leg value.
pub fn total_backing_with_market(pool: &MarketPool, v: &Vault) -> u64 {
    free_collateral(v).saturating_add(deployed_collateral_backing(pool, v))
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
        .unwrap_or(0)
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
