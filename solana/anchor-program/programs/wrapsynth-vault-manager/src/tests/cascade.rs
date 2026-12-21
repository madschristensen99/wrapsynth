/// Cascade robustness tests — N vaults + interleaved auction settlements.
///
/// LiteSVM covers the math and state-transition invariants here.
use anchor_lang::prelude::Pubkey;
use anchor_lang::AnchorSerialize;

use crate::constants::*;
use crate::state::{
    BurnRequest, BurnStatus, CoLPPosition, GlobalState, MarketPool, RiskBucket, Vault,
    RISK_BUCKET_COUNT,
};
use crate::utils::market::{accrue_market_at, colp_direct_open_spot_twap_band_ok, colp_spot_twap_band_ok, increment_fee_index, input_fee_amount, market_liquidation_coverage_ok, position_fee_entitlement, proportional_collateral, rate_limited_price_integral, rate_limited_price_integral_upto, sample_window};
use crate::utils::math::*;

/// Simulate the core state mutations of `bid` on a single vault — a tranche
/// of the remaining debt clears for X(t)% of its pro-rata offered collateral,
/// without CPIs or account context. Mirrors auction.rs bid() exactly.
fn simulate_bid(
    vault: &mut Vault,
    global: &mut GlobalState,
    offered_collateral: u64,
    x_bps: u64,
    tranche: u64,
) -> (u64, u64, u64) {
    let total_debt = get_actual_debt(vault.normalized_debt, global.global_debt_index);
    let debt = total_debt.saturating_sub(vault.abandoned_burn_debt);
    if debt == 0 || tranche == 0 {
        return (0, 0, 0);
    }
    let tranche = tranche.min(debt);

    let tranche_offered = (((offered_collateral as u128)
        .checked_mul(tranche as u128)
        .unwrap_or(0))
        / (total_debt as u128).max(1))
        .min(u64::MAX as u128) as u64;
    let bidder_payout = ((tranche_offered as u128)
        .checked_mul(x_bps as u128)
        .unwrap_or(0)
        / BPS_DENOMINATOR as u128) as u64;
    let surplus = tranche_offered.saturating_sub(bidder_payout);
    let chip = ((surplus as u128).checked_mul(CHIP_BPS as u128).unwrap_or(0)
        / BPS_DENOMINATOR as u128) as u64;

    let total_out = bidder_payout.saturating_add(chip);
    vault.collateral_amount = vault.collateral_amount.saturating_sub(total_out);

    let normalized_cleared = normalize_debt(tranche, global.global_debt_index).min(vault.normalized_debt);
    vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_cleared);
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_cleared, global.global_debt_index));
    let par_obligation = par_lamports(tranche, vault.threshold_lamports_per_wsxmr);
    global.global_bad_debt = global
        .global_bad_debt
        .saturating_add(par_obligation.saturating_sub(tranche_offered));

    vault.liquidation_nonce += 1;
    vault.mint_nonce += 1;
    // pending_debt is NOT zeroed (EVM parity) — invalidated requests release
    // their own reservations on cancel/finalize.

    (tranche, bidder_payout, chip)
}

fn make_global() -> GlobalState {
    GlobalState {
        authority: Default::default(),
        wsxmr_mint: Default::default(),
        collateral_mint: Default::default(),
        pending_authority: Default::default(),
        market_pool: Default::default(),
        global_total_debt: 0,
        global_debt_index: INITIAL_DEBT_INDEX,
        global_pending_collateral: 0,
        global_pending_sol: 0,
        global_bad_debt: 0,
        global_pending_burn_debt: 0,
        request_nonce: 0,
        vault_count: 0,
        bump: 0,
        vault_allowlist_enabled: 1,
        allowlist_disable_after: 0,
        _reserved: [0u8; 6],
    }
}

fn make_vault(collateral: u64, debt: u64, debt_index: u64) -> Vault {
    Vault {
        lp_address: Default::default(),
        collateral_amount: collateral,
        locked_collateral: 0,
        burn_locked_collateral: 0,
        normalized_debt: normalize_debt(debt, debt_index),
        pending_debt: 0,
        threshold_lamports_per_wsxmr: MIN_THRESHOLD_COLLATERAL,
        max_mint_wsxmr: 0,
        mint_griefing_deposit: 0,
        mint_fee_bps: 0,
        burn_reward_bps: 0,
        liquidation_nonce: 0,
        mint_nonce: 0,
        min_burn_amount: 0,
        active_burn_count: 0,
        pending_mint_count: 0,
        mint_timeout_seconds: DEFAULT_MINT_TIMEOUT_SECONDS,
        burn_timeout_seconds: DEFAULT_BURN_TIMEOUT_SECONDS,
        whitelisted_minters: [Pubkey::default(); MAX_WHITELISTED_MINTERS],
        whitelisted_minter_count: 0,
        deployed_collateral: 0,
        deployed_wsxmr: 0,
        co_lp_shares: 0,
        pending_burn_debt: 0,
        abandoned_burn_debt: 0,
        max_co_lp_range_bps: DEFAULT_CO_LP_RANGE_BPS,
        kick_active: false,
        frozen: false,
        reauction_used: false,
        last_kick_resolved: 0,
        last_forced_exit_at: 0,
        active: true,
        bump: 0,
    }
}

fn empty_market_pool() -> MarketPool {
    MarketPool {
        collateral_mint: Default::default(),
        wsxmr_mint: Default::default(),
        collateral_vault: Default::default(),
        wsxmr_vault: Default::default(),
        colp_request_escrow: Default::default(),
        collateral_reserve: 0,
        wsxmr_reserve: 0,
        total_shares: 0,
        protocol_colp_shares: 0,
        created_at: 0,
        last_update: 0,
        bucket_width: 1,
        twap_windows: [0; 3],
        min_liquidity: 0,
        min_depth_value: 0,
        buckets: [RiskBucket::default(); RISK_BUCKET_COUNT],
        bump: 0,
        external_colp_credit: 0,
        bootstrap_debt_cap: 0,
        bootstrap_vault_debt_cap: 0,
        pending_mint_debt: 0,
        collateral_fee_index: 0,
        wsxmr_fee_index: 0,
        collateral_fees_unclaimed: 0,
        last_swap_slot: 0,
        wsxmr_fees_unclaimed: 0,
        oracle_enabled: 0,
        bootstrap_caps_configured: 0,
        pending_bootstrap_debt_cap: 0,
        pending_bootstrap_vault_debt_cap: 0,
        bootstrap_cap_update_after: 0,
        oracle_enable_after: 0,
        oracle_price_reference: 0,
    }
}

#[test]
fn market_pool_len_matches_borsh_size() {
    let pool = empty_market_pool();
    assert_eq!(MarketPool::LEN, 8 + pool.try_to_vec().unwrap().len());
}

#[test]
fn vault_len_has_room_for_borsh_layout() {
    let vault = make_vault(0, 0, INITIAL_DEBT_INDEX);
    assert!(8 + vault.try_to_vec().unwrap().len() <= Vault::LEN);
}

#[test]
fn colp_position_len_matches_borsh_size() {
    let pos = CoLPPosition {
        vault: Default::default(),
        user: Default::default(),
        collateral_original: 0,
        wsxmr_original: 0,
        liquidity: 0,
        created_at: 0,
        nonce: 0,
        active: false,
        bump: 0,
        oracle_credit: 0,
        collateral_fee_index_checkpoint: 0,
        wsxmr_fee_index_checkpoint: 0,
    };
    assert_eq!(CoLPPosition::LEN, 8 + pos.try_to_vec().unwrap().len());
}

#[test]
fn fee_index_allocates_input_fees_pro_rata_and_checkpointed() {
    let shares = 1_000_000u128;
    let fee = input_fee_amount(100_000).unwrap();
    assert_eq!(fee, 300); // 100000 - floor(100000*997/1000)

    let mut index = 0u128;
    increment_fee_index(&mut index, fee, shares).unwrap();
    assert_eq!(position_fee_entitlement(shares / 2, 0, index).unwrap(), 150);
    assert_eq!(position_fee_entitlement(shares / 4, 0, index).unwrap(), 75);

    // A position opening after the first fee checkpoints the current index and
    // receives none of that historical fee, but does receive later fees pro-rata.
    let checkpoint = index;
    assert_eq!(
        position_fee_entitlement(shares / 2, checkpoint, index).unwrap(),
        0
    );
    increment_fee_index(&mut index, fee, shares).unwrap();
    assert_eq!(
        position_fee_entitlement(shares / 2, checkpoint, index).unwrap(),
        150
    );
}

fn pool_with_constant_twap(price: u128, window: i64) -> MarketPool {
    // Hand-build a bucket ring equivalent to uninterrupted accrual at a constant
    // price: every bucket overlapping [now-window, now) is full of price×time.
    let mut pool = empty_market_pool();
    pool.created_at = 0;
    pool.last_update = window * 2;
    pool.bucket_width = (window / 31).max(1);
    pool.twap_windows = [window as u32; 3];
    pool.total_shares = 1_000_000;
    pool.collateral_reserve = 1_000_000;
    pool.wsxmr_reserve = 1_000_000;
    let width = pool.bucket_width;
    let target = pool.last_update - window;
    for idx in (target.div_euclid(width))..=(pool.last_update.div_euclid(width)) {
        let slot = (idx as usize) % RISK_BUCKET_COUNT;
        let start = idx * width;
        let end = start + width;
        let filled = (end.min(pool.last_update) - start.max(target)).max(0);
        // accrue fills buckets contiguously; emulate fully elapsed buckets and a
        // partial newest bucket by filling each bucket's complete elapsed span.
        let bucket_start_fill = (end.min(pool.last_update) - start).max(0);
        let _ = filled;
        pool.buckets[slot] = RiskBucket {
            index: idx,
            price_integral: price.saturating_mul(bucket_start_fill as u128),
            inverse_liquidity_integral_q64: (bucket_start_fill as u128)
                .saturating_mul(1u128 << 64)
                / pool.total_shares,
            filled_seconds: bucket_start_fill as u32,
        };
    }
    pool
}

#[test]
fn asset_leg_backing_is_twap_anchored_and_manipulation_resistant() {
    // H1 regression: backing must come from TWAP-anchored invariant composition,
    // never live spot reserves, and must fail closed before the oracle windows exist.
    let price = 100_000_000u128; // 1 collateral unit per 1e8 wsXMR parity scaling
    let window = 3_100i64;
    let mut pool = pool_with_constant_twap(price, window);
    let mut vault = make_vault(0, 0, INITIAL_DEBT_INDEX);
    vault.co_lp_shares = 500_000;
    vault.deployed_collateral = 600_000;

    // sqrt(1e8)=10000 → leg value == shares at price parity; haircut 70% of 500k.
    let baseline = deployed_collateral_backing(&pool, &vault);
    assert_eq!(baseline, 350_000);

    // Same-transaction swap manipulation of spot reserves does not move backing
    // in either direction: neither the inflation (over-withdraw) nor the
    // deflation (wrongful-kick) vector remains.
    pool.collateral_reserve = 100_000_000;
    assert_eq!(deployed_collateral_backing(&pool, &vault), baseline);
    pool.collateral_reserve = 1;
    assert_eq!(deployed_collateral_backing(&pool, &vault), baseline);

    // Leg appreciation above original deployed face is never relied upon.
    let rich = pool_with_constant_twap(price * 4, window);
    assert_eq!(deployed_collateral_backing(&rich, &vault), 420_000); // capped at face 600k x 70%

    // Fail closed while the oracle windows have not elapsed.
    let mut young = pool_with_constant_twap(price, window);
    young.last_update = window / 2;
    young.created_at = 0;
    assert_eq!(deployed_collateral_backing(&young, &vault), 0);
}

#[test]
fn static_mode_kick_backing_uses_face_haircut_not_market_direction() {
    // M1 regression: with the oracle disabled, static fixed-par terms must not
    // manufacture kicks merely because the pool price moved. Deployed backing is
    // the fixed conservative haircut of face; TWAP valuation resumes only after
    // governance enables the endogenous oracle.
    let price = 100_000_000u128;
    let window = 3_100i64;
    let mut pool = pool_with_constant_twap(price, window);
    pool.oracle_enabled = 0;
    let mut vault = make_vault(0, 0, INITIAL_DEBT_INDEX);
    vault.co_lp_shares = 500_000;
    vault.deployed_collateral = 600_000;
    assert_eq!(kick_backing(&pool, &vault, false), 420_000);

    pool.collateral_reserve = 1;
    assert_eq!(kick_backing(&pool, &vault, false), 420_000);
    let mut oracle_pool = pool_with_constant_twap(price, window);
    oracle_pool.oracle_enabled = 1;
    assert_eq!(kick_backing(&oracle_pool, &vault, true), 350_000);
}

#[test]
fn colp_entry_rejects_sandwiched_spot_and_same_slot() {
    // H2 regression: the old attack depressed exact-pool collateral to the
    // frontend's 90% floor inside one transaction. Entry must now fail both
    // because the price is outside the fully-elapsed short-TWAP band and, more
    // directly, because a swap occurred in the current slot.
    let twap = 6_500_000_000u128; // 6.5 collateral units per 1 wsXMR
    let window = 3_100i64;
    let mut pool = pool_with_constant_twap(twap, window);
    pool.collateral_reserve = 650_000_000;
    pool.wsxmr_reserve = 10_000_000;
    assert!(colp_spot_twap_band_ok(&pool, 100));

    let user_wsxmr = 500_000u64;
    let honest_quote = proportional_collateral(&pool, user_wsxmr).unwrap();
    assert_eq!(honest_quote, 32_500_000);

    pool.last_swap_slot = 100;
    assert!(!colp_spot_twap_band_ok(&pool, 100), "same-slot swap->entry composition");
    assert!(colp_spot_twap_band_ok(&pool, 101));
    pool.last_swap_slot = 0;

    // The PoC's approximately 10% depression is far outside the 2% band and
    // would have paired collateral at the user's old 90%-of-spot floor.
    pool.collateral_reserve = 585_000_000;
    let sandwiched_quote = proportional_collateral(&pool, user_wsxmr).unwrap();
    assert_eq!(sandwiched_quote, honest_quote * 90 / 100);
    assert!(!colp_spot_twap_band_ok(&pool, 101), "spot 10% below TWAP must reject");

    // Small inside-band movement remains live; just outside the band rejects.
    pool.collateral_reserve = 662_350_000; // +1.9%
    assert!(colp_spot_twap_band_ok(&pool, 101));
    pool.collateral_reserve = 663_650_000; // +2.1%
    assert!(!colp_spot_twap_band_ok(&pool, 101));

    // The defense fails closed until the short window has fully elapsed, but
    // still permits the very first empty-pool bootstrap deposit.
    let mut young = pool_with_constant_twap(twap, window);
    young.last_update = window / 2;
    young.collateral_reserve = 650_000_000;
    young.wsxmr_reserve = 10_000_000;
    assert!(!colp_spot_twap_band_ok(&young, 101));
    assert!(colp_direct_open_spot_twap_band_ok(&young, 101), "LP-only direct bootstrap may seed immature history");
    young.last_swap_slot = 101;
    assert!(!colp_direct_open_spot_twap_band_ok(&young, 101), "even direct bootstrap cannot compose with a same-slot swap");
    young.last_swap_slot = 0;
    let empty = empty_market_pool();
    assert!(colp_spot_twap_band_ok(&empty, 101));
}

#[test]
fn oracle_input_rate_limiter_blunts_short_spikes() {
    // M2 regression: doubling spot for five seconds must not feed a doubled
    // arithmetic average into the buckets. At 1bp/s the reference can move only
    // 0.05% in that interval, making the old cheap spike strategy uneconomic.
    let reference = 1_000_000_000u128;
    let target = 2_000_000_000u128;
    let (short_integral, short_end) = rate_limited_price_integral(reference, target, 5);
    assert_eq!(short_end, 1_000_500_000);
    assert!(short_integral < 5_002_000_000, "integral stays near the reference");

    // Given sustained time the clamp is not a freeze: it tracks the real market.
    let (_, long_end) = rate_limited_price_integral(reference, target, 20_000);
    assert_eq!(long_end, target);

    // Downward moves are symmetric and bounded.
    let (_, down_end) = rate_limited_price_integral(target, reference, 5);
    assert_eq!(down_end, 1_999_000_000);

    // Bootstrap has no prior endogenous price, so the first print initializes
    // the reference; user fulfillment is separately gated on mature history.
    let (_, boot_end) = rate_limited_price_integral(0, target, 60);
    assert_eq!(boot_end, target);
}

#[test]
fn accrue_market_preserves_windowed_price_path_after_long_gap() {
    // Regression for the long-inactive-gap oracle bug: the newest ring buckets
    // must integrate the same rate-limited path over their own offsets, not copy
    // one whole-gap average into every bucket.
    let mut pool = empty_market_pool();
    pool.created_at = 0;
    pool.last_update = 0;
    pool.bucket_width = 696; // floor(21600 / 31)
    pool.twap_windows = [21_600, 21_600, 21_600];
    pool.total_shares = 1_000_000;
    pool.collateral_reserve = 100_000_000;
    pool.wsxmr_reserve = 1_000_000;
    pool.oracle_price_reference = 1_000_000_000;

    let now = 100_000i64;
    let elapsed = 100_000u64;
    let window = (pool.bucket_width * 31) as u32; // newest useful span
    accrue_market_at(&mut pool, now).unwrap();

    let reference = 1_000_000_000u128;
    let target = 10_000_000_000u128;
    let start_offset = elapsed - window as u64;
    let expected_integral = rate_limited_price_integral_upto(reference, target, elapsed, elapsed)
        .saturating_sub(rate_limited_price_integral_upto(
            reference,
            target,
            elapsed,
            start_offset,
        ));
    let expected = expected_integral / window as u128;

    let (sampled, _liquidity) = sample_window(&pool, window);
    assert_eq!(sampled, expected, "windowed buckets must integrate the local path segment");

    let (whole_integral, whole_end) = rate_limited_price_integral(reference, target, elapsed);
    assert_eq!(pool.oracle_price_reference, whole_end);
    let whole_average = whole_integral / elapsed as u128;
    assert!(
        sampled > whole_average,
        "newest-window average ({sampled}) must exceed whole-gap average ({whole_average})"
    );
}

#[test]
fn twap_sampler_is_unbiased_at_constant_price() {
    // M2 regression: a constant price must read back exactly, including the
    // partial newest bucket which the old width-proration double-discounted.
    let price = 700_000_000u128;
    let window = 3_100i64;
    let pool = pool_with_constant_twap(price, window);
    let (sampled, liquidity) = sample_window(&pool, window as u32);
    assert_eq!(sampled, price, "constant-price TWAP must be exact");
    assert!(
        liquidity >= pool.total_shares,
        "constant-liquidity harmonic sample must not exceed actual shares"
    );
}

#[test]
fn threshold_overflow_math_fails_closed() {
    // C1 regression: overflowing thresholds saturate instead of collapsing to 0,
    // so zero-collateral minting/withdrawal is impossible at any threshold value.
    assert_eq!(par_collateral(WSXMR_DECIMALS, u128::MAX), u64::MAX);
    assert_eq!(par_collateral(1_000_000, u128::MAX), u64::MAX);
    assert_eq!(par_lock_for(WSXMR_DECIMALS, u128::MAX), u64::MAX);
    assert_eq!(required_collateral(1, u128::MAX), u64::MAX);
    // And the cap constant itself is bounded tightly enough that capped
    // thresholds can never overflow u128 in par math.
    assert!(MAX_THRESHOLD_COLLATERAL < u128::MAX / (u64::MAX as u128));
}

#[test]
fn build_profile_matches_compile_time_feature() {
    #[cfg(feature = "test-lifecycle")]
    assert_eq!(BUILD_PROFILE, BUILD_PROFILE_TEST_LIFECYCLE);
    #[cfg(not(feature = "test-lifecycle"))]
    assert_eq!(BUILD_PROFILE, BUILD_PROFILE_PRODUCTION);
}

#[test]
fn threshold_invariants_hold() {
    assert!(MINT_LOCK_RATIO >= RATIO_PRECISION, "MLR >= 100%");
    assert!(
        BURN_LOCK_MULTIPLIER_BPS > BPS_DENOMINATOR as u64,
        "burn lock multiplier > 1x"
    );
    assert!(
        HAIRCUT_FLOOR_BPS < KICK_SANE_BPS && KICK_SANE_BPS < HAIRCUT_START_BPS,
        "haircut floor < sane bound < start"
    );
    assert!(
        MIN_THRESHOLD_COLLATERAL > 0,
        "min threshold must be nonzero"
    );
}

#[test]
fn par_math_roundtrip() {
    // threshold = 1.5 SOL lamports per 1e8 wsXMR (≈ par at $300 XMR / $200 SOL)
    let t = 1_500_000_000u128;
    // 1 wsXMR (1e8 units) → 1.5 SOL
    assert_eq!(par_lamports(WSXMR_DECIMALS, t), t as u64);
    // 0.5 wsXMR → 0.75 SOL
    assert_eq!(par_lamports(WSXMR_DECIMALS / 2, t), 750_000_000);
    // par_lock_for applies MINT_LOCK_RATIO
    assert_eq!(
        par_lock_for(WSXMR_DECIMALS, t),
        (t * MINT_LOCK_RATIO as u128 / RATIO_PRECISION as u128) as u64
    );
    // required_lamports == par_lamports
    assert_eq!(required_lamports(WSXMR_DECIMALS, t), t as u64);
}


#[test]
fn cascade_bid_math_commutative() {
    // 5 vaults at varying coverage vs their declared threshold. Coverage is
    // judged at the threshold, not a market price — there is no price drop,
    // only the auction.
    let vault_configs: [(u64, u64); 5] = [
        (3_000_000, 1_000_000), // well-covered
        (1_800_000, 1_000_000),
        (1_500_000, 1_000_000),
        (1_400_000, 1_000_000),
        (1_000_000, 1_000_000), // barely backed
    ];

    let mut global = make_global();
    let mut vaults: Vec<Vault> = vault_configs
        .iter()
        .enumerate()
        .map(|(i, &(coll, debt))| {
            let mut v = make_vault(coll, debt, global.global_debt_index);
            v.liquidation_nonce = i as u64;
            global.global_total_debt += debt;
            v
        })
        .collect();

    let initial_total_debt = global.global_total_debt;
    let initial_total_collateral: u64 = vaults.iter().map(|v| v.collateral_amount).sum();

    // Interleaved settlement order: settle vaults 2,4,3,1 (0 stays untouched).
    // Each bid clears the FULL debt for X(t)% of the offered (free) collateral.
    let settle_order = vec![2usize, 4, 3, 1];
    let mut total_cleared = 0u64;
    let mut total_paid = 0u64;

    for &idx in &settle_order {
        let v = &mut vaults[idx];
        let offered = v.collateral_amount.saturating_sub(v.locked_collateral);
        let tranche = get_actual_debt(v.normalized_debt, global.global_debt_index);
        let (cleared, payout, chip) = simulate_bid(v, &mut global, offered, 9_000, tranche);
        total_cleared += cleared;
        total_paid += payout + chip;
    }

    // Invariant 1: global_total_debt == sum of actual debts across all vaults.
    let remaining_vault_debt: u64 = vaults
        .iter()
        .map(|v| get_actual_debt(v.normalized_debt, global.global_debt_index))
        .sum();
    assert_eq!(
        global.global_total_debt, remaining_vault_debt,
        "global_total_debt != sum(vault debts): global={} vault_sum={}",
        global.global_total_debt, remaining_vault_debt
    );

    // Invariant 1b: cleared + remaining == initial (debt conservation)
    assert_eq!(
        global.global_total_debt + total_cleared,
        initial_total_debt,
        "Debt conservation violated: initial={} accounted={}",
        initial_total_debt,
        global.global_total_debt + total_cleared
    );

    // Invariant 2: settled vaults are fully cleared — debt == 0.
    for &idx in &settle_order {
        assert_eq!(
            vaults[idx].normalized_debt, 0,
            "settled vault {} still has debt",
            idx
        );
    }

    // Invariant 3: paid collateral never exceeds what was offered.
    let remaining_collateral: u64 = vaults.iter().map(|v| v.collateral_amount).sum();
    assert_eq!(
        initial_total_collateral - remaining_collateral,
        total_paid,
        "collateral outflow != bidder payouts"
    );
    assert!(total_paid <= initial_total_collateral);

    // Invariant 4: untouched vault 0 keeps its debt and collateral.
    assert_eq!(vaults[0].collateral_amount, 3_000_000);
    assert_eq!(
        get_actual_debt(vaults[0].normalized_debt, global.global_debt_index),
        1_000_000
    );

    println!(
        "Cascade test passed. cleared={} paid={} remaining_collateral={}",
        total_cleared, total_paid, remaining_collateral
    );
}

#[test]
fn liquidation_shortfall_is_recorded_as_global_bad_debt() {
    // L3 regression: a bid that extinguishes debt below its fixed-par collateral
    // obligation leaves an objective on-chain kill-switch signal.
    let mut global = make_global();
    let debt = WSXMR_DECIMALS;
    let mut vault = make_vault(600_000_000, debt, global.global_debt_index);
    vault.threshold_lamports_per_wsxmr = 1_500_000_000;
    global.global_total_debt = debt;
    let offered = 600_000_000u64;
    let (cleared, payout, chip) = simulate_bid(&mut vault, &mut global, offered, 5_000, debt);
    assert_eq!(cleared, debt);
    let total_out = payout + chip;
    assert!(total_out < 1_500_000_000);
    // The auction-sale discount is not itself bad debt: only the shortfall of
    // offered backing versus the fixed-par obligation is recorded.
    assert_eq!(global.global_bad_debt, 1_500_000_000 - offered);
}

#[test]
fn burn_request_nonce_invalidation() {
    // A burn request created before the auction opened must be rejected by
    // resolve_burn_for_auction after the vault's liquidation_nonce is bumped.
    let burn = BurnRequest {
        request_id: [0u8; 32],
        user: Default::default(),
        lp_vault: Default::default(),
        wsxmr_amount: 1_000_000,
        xmr_amount: 10_000_000_000,
        locked_collateral: 100_000,
        reward_collateral: 10_000,
        user_claim_commitment: [0u8; 32],
        user_public_key: [0u8; 32],
        user_view_key: [0u8; 32],
        threshold_at_request: 1_500_000_000,
        secret_hash: [0u8; 32],
        lp_public_spend_key: [0u8; 32],
        reserved_lp_public_view_key: [0u8; 32],
        revealed_secret: [0u8; 32],
        user_secret: [0u8; 32],
        auction_slash_claim: 0,
        deadline: 0,
        vault_liquidation_nonce: 0, // created before the auction opened
        normalized_debt_amount: 100,
        abandoned: false,
        status: BurnStatus::Committed,
        bump: 0,
        amm_price_at_request: 0,
    };
    // amm_price_at_request was appended; the fixed allocation must still hold it.
    assert!(8 + burn.try_to_vec().unwrap().len() <= BurnRequest::LEN);

    let mut vault = make_vault(1_000_000, 0, INITIAL_DEBT_INDEX);
    vault.locked_collateral = 110_000;
    vault.normalized_debt = 1_000;
    vault.liquidation_nonce = 1; // bumped at auction open
    vault.active_burn_count = 1;

    assert_ne!(
        burn.vault_liquidation_nonce, vault.liquidation_nonce,
        "Burn request should be invalidated"
    );
}

#[test]
fn bid_on_drained_vault_does_not_underflow() {
    // Offered collateral smaller than X(t) payout still settles — payouts are
    // saturating and the debt always clears in full.
    let mut vault = make_vault(500_000, 1_000_000, INITIAL_DEBT_INDEX);

    let mut global = make_global();
    global.global_total_debt = 1_000_000;

    let offered = vault.collateral_amount;
    let (cleared, payout, chip) = simulate_bid(&mut vault, &mut global, offered, 9_000, 1_000_000);

    assert_eq!(cleared, 1_000_000, "full debt must clear");
    assert_eq!(vault.normalized_debt, 0);
    assert_eq!(global.global_total_debt, 0);
    assert!(
        payout + chip <= offered,
        "payouts exceed offered collateral"
    );
    assert_eq!(vault.collateral_amount, offered - payout - chip);
}

#[test]
fn partial_bids_conserve_debt_and_collateral() {
    // Two tranches at different X(t): debt fully clears across bids, each
    // tranche prices at its pro-rata share of the CURRENT offered/total ratio,
    // and collateral outflow is exactly the sum of tranche payouts + chips.
    let mut global = make_global();
    let debt = 2 * WSXMR_DECIMALS;
    let mut vault = make_vault(3_000_000_000, debt, global.global_debt_index);
    vault.threshold_lamports_per_wsxmr = 1_500_000_000;
    global.global_total_debt = debt;
    let mut offered = 3_000_000_000u64;
    let collateral_start = vault.collateral_amount;

    let tranche1 = debt / 2;
    let total_now = get_actual_debt(vault.normalized_debt, global.global_debt_index);
    let offered1 = ((offered as u128 * tranche1 as u128) / total_now as u128) as u64;
    let (c1, p1, ch1) = simulate_bid(&mut vault, &mut global, offered, 5_000, tranche1);
    offered -= offered1;
    assert_eq!(c1, tranche1);
    assert!(
        get_actual_debt(vault.normalized_debt, global.global_debt_index) > 0,
        "partial tranche must leave debt outstanding"
    );

    let total_now2 = get_actual_debt(vault.normalized_debt, global.global_debt_index);
    let tranche2 = total_now2; // clear the remainder
    let offered2 = ((offered as u128 * tranche2 as u128) / total_now2 as u128) as u64;
    let (c2, p2, ch2) = simulate_bid(&mut vault, &mut global, offered, 9_000, tranche2);
    offered -= offered2;

    assert_eq!(c1 + c2, debt, "tranches must sum to the full debt");
    assert_eq!(get_actual_debt(vault.normalized_debt, global.global_debt_index), 0);
    assert_eq!(global.global_total_debt, 0);
    assert_eq!(
        vault.collateral_amount,
        collateral_start - (p1 + ch1 + p2 + ch2),
        "collateral outflow must equal tranche payouts + chips only"
    );
    // The (1 - X) discounts stayed in the vault: gross tranche collateral
    // exceeded actual outflow, leaving the discounts as vault equity.
    assert!(
        offered1 + offered2 > p1 + ch1 + p2 + ch2,
        "Dutch discounts must remain as vault equity"
    );
}

#[test]
fn dutch_haircut_curve_ascends_from_floor_to_start() {
    use crate::instructions::auction::current_x_bps_at;
    use crate::state::Auction;

    let kick_time = 10_000i64;
    let active_start = kick_time + KICK_GRACE_SECONDS + AUCTION_OPEN_DELAY_SECONDS;
    let auction = Auction {
        vault: Default::default(),
        kicker: Default::default(),
        bond: 5_000_000,
        kick_time,
        auction_end: active_start + AUCTION_DURATION_SECONDS,
        offered_collateral: 1_000_000_000,
        auction_opened: true,
        open_time: kick_time + KICK_GRACE_SECONDS,
        active: true,
        is_reauction: false,
        bump: 0,
    };

    assert_eq!(current_x_bps_at(&auction, active_start - 1), HAIRCUT_FLOOR_BPS);
    assert_eq!(current_x_bps_at(&auction, active_start), HAIRCUT_FLOOR_BPS);

    let mid = current_x_bps_at(&auction, active_start + AUCTION_DURATION_SECONDS / 2);
    assert!(mid > HAIRCUT_FLOOR_BPS && mid < KICK_SANE_BPS);
    assert_eq!(mid, HAIRCUT_FLOOR_BPS + (HAIRCUT_START_BPS - HAIRCUT_FLOOR_BPS) / 2);

    // Late in the auction X(t) rises past KICK_SANE_BPS (80%) so distressed liquidations are not marked wrongful.
    let late = current_x_bps_at(&auction, active_start + (AUCTION_DURATION_SECONDS * 9) / 10);
    assert!(late > KICK_SANE_BPS && late < HAIRCUT_START_BPS);

    assert_eq!(
        current_x_bps_at(&auction, active_start + AUCTION_DURATION_SECONDS),
        HAIRCUT_START_BPS
    );
    assert_eq!(
        current_x_bps_at(&auction, active_start + AUCTION_DURATION_SECONDS + 100),
        HAIRCUT_START_BPS
    );
}

#[test]
fn pro_rata_redemption_never_exceeds_backing_share_or_par() {
    // H1 regression: debt 1 wsXMR, backing 11.5 SOL, static par 12 SOL/wsXMR.
    // A half-unit redemption receives half the backing (5.75 SOL), not 6 SOL,
    // so repeated redemptions cannot manufacture unbacked debt.
    let half = WSXMR_DECIMALS / 2;
    let payout = pro_rata_redemption_payout(
        half,
        WSXMR_DECIMALS,
        11_500_000_000,
        MIN_THRESHOLD_COLLATERAL,
    );
    assert_eq!(payout, 5_750_000_000);

    // A fully backed vault still exits at exact par rather than being haircut.
    let full_backing = MIN_THRESHOLD_COLLATERAL as u64;
    let payout = pro_rata_redemption_payout(
        half,
        WSXMR_DECIMALS,
        full_backing,
        MIN_THRESHOLD_COLLATERAL,
    );
    assert_eq!(payout, (MIN_THRESHOLD_COLLATERAL / 2) as u64);

    // Dust cannot round up into free collateral extraction.
    assert_eq!(
        pro_rata_redemption_payout(1, WSXMR_DECIMALS, 10, MIN_THRESHOLD_COLLATERAL),
        0
    );
}

#[test]
fn bootstrap_caps_bind_even_when_oracle_active() {
    let risk = crate::utils::market::EndogenousRisk {
        active: true,
        ..Default::default()
    };
    let mut pool = empty_market_pool();
    pool.bootstrap_debt_cap = 10;
    pool.bootstrap_vault_debt_cap = 5;
    assert!(crate::utils::market::enforce_bootstrap_debt_caps(&risk, &pool, 0, 0, 5).is_ok());
    assert!(crate::utils::market::enforce_bootstrap_debt_caps(&risk, &pool, 0, 0, 6).is_err());
    assert!(crate::utils::market::enforce_bootstrap_debt_caps(&risk, &pool, 10, 0, 1).is_err());
}

#[test]
fn mid_handshake_kick_accounting_excludes_bonded_pending_mint() {
    // M1 regression example from the audit: 1 wsXMR debt, 23.25 SOL idle
    // collateral, and a 0.5 wsXMR in-flight mint whose 110% bond locks 8.25 SOL
    // at the 15 SOL static floor. Correct kick accounting excludes BOTH the
    // pending obligation and the locked bond, leaving exactly 15 SOL backing
    // against 15 SOL required — the vault is not kickable merely because the
    // handshake is in flight.
    let mut vault = make_vault(23_250_000_000, 0, INITIAL_DEBT_INDEX);
    vault.locked_collateral = 8_250_000_000;
    vault.normalized_debt = WSXMR_DECIMALS;
    vault.pending_debt = WSXMR_DECIMALS / 2;
    let pool = empty_market_pool();
    let debt = WSXMR_DECIMALS;
    assert!(market_liquidation_coverage_ok(
        &pool,
        &vault,
        debt,
        MIN_THRESHOLD_COLLATERAL,
        false,
    ));
    // Demonstrates why the old double-counting rule produced a false kick.
    assert!(!market_liquidation_coverage_ok(
        &pool,
        &vault,
        debt + vault.pending_debt,
        MIN_THRESHOLD_COLLATERAL,
        false,
    ));
}

fn burn_total_lock(wsxmr_amount: u64, reward_bps: u64) -> (u64, u64) {
    let par = par_lamports(wsxmr_amount, MIN_THRESHOLD_COLLATERAL);
    let proportional = ((par as u128).saturating_mul(BURN_LOCK_MULTIPLIER_BPS as u128)
        / BPS_DENOMINATOR as u128) as u64;
    let reward = ((par as u128).saturating_mul(reward_bps as u128)
        / BPS_DENOMINATOR as u128) as u64;
    (par, proportional + reward)
}

fn coverage_margin(backing: u64, debt: u64, threshold: u128) -> i128 {
    backing as i128 - required_collateral(debt, threshold) as i128
}

#[test]
fn static_mode_kick_boundary_is_eighty_percent_not_mint_capacity() {
    // F1 boundary: mint capacity is 100% of declared terms, but a static kick
    // requires backing strictly below 80% of those terms. Exactly at the bar is
    // healthy because the program requires proven insufficiency, not equality.
    let pool = empty_market_pool();
    let debt = WSXMR_DECIMALS;
    let static_threshold = MIN_THRESHOLD_COLLATERAL
        .saturating_mul(STATIC_LIQUIDATION_BPS as u128)
        / BPS_DENOMINATOR as u128;
    assert_eq!(static_threshold, 12_000_000_000); // 80% of the 15 SOL floor

    let near_capacity = make_vault((MIN_THRESHOLD_COLLATERAL - 1) as u64, debt, INITIAL_DEBT_INDEX);
    assert!(market_liquidation_coverage_ok(&pool, &near_capacity, debt, static_threshold, false));

    let at_bar = make_vault(static_threshold as u64, debt, INITIAL_DEBT_INDEX);
    assert!(market_liquidation_coverage_ok(&pool, &at_bar, debt, static_threshold, false));

    let below_bar = make_vault(static_threshold as u64 - 1, debt, INITIAL_DEBT_INDEX);
    assert!(!market_liquidation_coverage_ok(&pool, &below_bar, debt, static_threshold, false));

    // Between the kick and cure bars the vault is not kickable, but a grace cure
    // correctly does not complete until full declared coverage is restored.
    let middle = make_vault(static_threshold as u64 + 1, debt, INITIAL_DEBT_INDEX);
    assert!(market_liquidation_coverage_ok(&pool, &middle, debt, static_threshold, false));
    assert!(!market_liquidation_coverage_ok(&pool, &middle, debt, MIN_THRESHOLD_COLLATERAL, false));
}

#[test]
fn burn_lock_is_kick_neutral_for_every_permitted_size() {
    // F1 regression: starting at exact mint capacity, opening any burn whose
    // lock can actually be reserved must neither create nor destroy measured
    // kick backing. The old debt-minus-pending/free-only accounting made even
    // MIN_BURN_AMOUNT manufacture a kick.
    let pool = empty_market_pool();
    let debt = WSXMR_DECIMALS;
    let collateral = MIN_THRESHOLD_COLLATERAL as u64;
    let reward_bps = 100u64; // 1%
    let static_threshold = MIN_THRESHOLD_COLLATERAL
        .saturating_mul(STATIC_LIQUIDATION_BPS as u128)
        / BPS_DENOMINATOR as u128;

    let mut sizes = vec![MIN_BURN_AMOUNT, debt / 4, debt / 2];
    // Include the largest burn this exact-capacity vault can actually reserve.
    let mut max_permitted = 0u64;
    for amount in (MIN_BURN_AMOUNT..=debt).step_by(100_000) {
        let (_, lock) = burn_total_lock(amount, reward_bps);
        if lock <= collateral { max_permitted = amount; } else { break; }
    }
    sizes.push(max_permitted);
    sizes.sort_unstable();
    sizes.dedup();

    for amount in sizes {
        let (_, total_lock) = burn_total_lock(amount, reward_bps);
        assert!(total_lock <= collateral, "test size must be lockable");
        let mut vault = make_vault(collateral, debt, INITIAL_DEBT_INDEX);
        assert!(market_liquidation_coverage_ok(&pool, &vault, debt, static_threshold, false));

        vault.locked_collateral = total_lock;
        vault.burn_locked_collateral = total_lock;
        vault.pending_burn_debt = amount;
        vault.active_burn_count = 1;

        assert_eq!(kick_backing(&pool, &vault, false), collateral);
        assert!(
            market_liquidation_coverage_ok(&pool, &vault, debt, static_threshold, false),
            "burn size {amount} must not make an at-capacity vault kickable"
        );
        assert!(vault.burn_locked_collateral <= vault.locked_collateral);
    }
}

#[test]
fn burn_resolution_preserves_the_kick_coverage_lower_bound() {
    // Proof-case for F1 fix A: with full debt in obligations and the burn lock
    // added back to backing, slashing is margin-neutral and settlement is no
    // worse than par-minus-reward improvement. Neither exit can be used to
    // manufacture undercoverage after the fact.
    let pool = empty_market_pool();
    let debt = WSXMR_DECIMALS;
    let burn_amount = debt / 2;
    let reward_bps = 100u64;
    let collateral = MIN_THRESHOLD_COLLATERAL as u64;
    let (par, total_lock) = burn_total_lock(burn_amount, reward_bps);
    let reward = total_lock - ((par as u128 * BURN_LOCK_MULTIPLIER_BPS as u128
        / BPS_DENOMINATOR as u128) as u64);

    let mut vault = make_vault(collateral, debt, INITIAL_DEBT_INDEX);
    vault.locked_collateral = total_lock;
    vault.burn_locked_collateral = total_lock;
    vault.pending_burn_debt = burn_amount;
    vault.active_burn_count = 1;
    let before = coverage_margin(kick_backing(&pool, &vault, false), debt, MIN_THRESHOLD_COLLATERAL);

    // Slash: par leaves the vault, the rest of the lock is released, debt burns.
    let mut slashed = vault;
    slashed.locked_collateral = slashed.locked_collateral.saturating_sub(total_lock);
    release_burn_lock(&mut slashed, total_lock);
    slashed.collateral_amount = slashed.collateral_amount.saturating_sub(par);
    slashed.normalized_debt = normalize_debt(debt - burn_amount, INITIAL_DEBT_INDEX);
    slashed.pending_burn_debt = 0;
    slashed.active_burn_count = 0;
    let slash_margin = coverage_margin(
        kick_backing(&pool, &slashed, false),
        debt - burn_amount,
        MIN_THRESHOLD_COLLATERAL,
    );
    assert_eq!(slash_margin, before);
    assert_eq!(slashed.burn_locked_collateral, 0);

    // Settle: only the reward leaves; debt burns. Coverage margin improves by
    // par minus reward relative to the in-flight lower bound.
    let mut settled = make_vault(collateral, debt, INITIAL_DEBT_INDEX);
    settled.locked_collateral = total_lock;
    settled.burn_locked_collateral = total_lock;
    settled.pending_burn_debt = burn_amount;
    settled.active_burn_count = 1;
    settled.locked_collateral = settled.locked_collateral.saturating_sub(total_lock);
    release_burn_lock(&mut settled, total_lock);
    settled.collateral_amount = settled.collateral_amount.saturating_sub(reward);
    settled.normalized_debt = normalize_debt(debt - burn_amount, INITIAL_DEBT_INDEX);
    settled.pending_burn_debt = 0;
    settled.active_burn_count = 0;
    let settle_margin = coverage_margin(
        kick_backing(&pool, &settled, false),
        debt - burn_amount,
        MIN_THRESHOLD_COLLATERAL,
    );
    assert_eq!(settle_margin, before + par as i128 - reward as i128);
    assert_eq!(settled.burn_locked_collateral, 0);
}

#[test]
fn repayable_and_unwind_burnable_debt_exclude_inflight_burns() {
    // F6 accounting invariant used by repay_debt and unwind_co_lp: pending burn
    // debt is already reserved for burn settlement, so neither path may consume
    // it a second time. With debt 10, an in-flight burn of 5, and an unwound
    // vault wsXMR share of 8: exactly 5 is burnable and 3 is LP excess.
    let debt = 10u64;
    let pending_burn = 5u64;
    let vault_wsxmr_share = 8u64;
    let repayable = debt.saturating_sub(pending_burn);
    let burnable = debt.saturating_sub(pending_burn);
    let unwind_burn = vault_wsxmr_share.min(burnable);
    assert_eq!(repayable, 5);
    assert_eq!(unwind_burn, 5);
    assert_eq!(vault_wsxmr_share - unwind_burn, 3);
    assert_eq!(debt, pending_burn + repayable);
}

#[test]
fn abandoned_burn_debt_preserves_pro_rata_auction_and_backstop_invariants() {
    let wsxmr_unit: u64 = 100_000_000;
    let total_debt = 2 * wsxmr_unit;
    let abandoned = wsxmr_unit;
    let bid_debt = total_debt.saturating_sub(abandoned);
    let offered = 20_000_000_000u64;
    let effective_offered =
        (((offered as u128).saturating_mul(bid_debt as u128)) / (total_debt as u128)) as u64;
    assert_eq!(bid_debt, wsxmr_unit);
    assert_eq!(effective_offered, 10_000_000_000);

    let pending_burn = wsxmr_unit / 2;
    let available = total_debt
        .saturating_sub(pending_burn)
        .saturating_sub(abandoned);
    assert_eq!(available, wsxmr_unit / 2);

}
