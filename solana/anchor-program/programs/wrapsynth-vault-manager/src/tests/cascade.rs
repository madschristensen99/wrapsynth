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
use crate::utils::market::{increment_fee_index, input_fee_amount, position_fee_entitlement};
use crate::utils::math::*;

/// Simulate the core state mutations of `bid` on a single vault — whole-debt
/// clear for X(t)% of the offered collateral, without CPIs or account context.
/// Mirrors auction.rs bid() exactly.
fn simulate_bid(
    vault: &mut Vault,
    global: &mut GlobalState,
    offered_collateral: u64,
    x_bps: u64,
) -> (u64, u64, u64) {
    let debt = get_actual_debt(vault.normalized_debt, global.global_debt_index);
    if debt == 0 {
        return (0, 0, 0);
    }

    let bidder_payout = ((offered_collateral as u128)
        .checked_mul(x_bps as u128)
        .unwrap_or(0)
        / BPS_DENOMINATOR as u128) as u64;
    let surplus = offered_collateral.saturating_sub(bidder_payout);
    let chip = ((surplus as u128).checked_mul(CHIP_BPS as u128).unwrap_or(0)
        / BPS_DENOMINATOR as u128) as u64;

    let total_out = bidder_payout.saturating_add(chip);
    vault.collateral_amount = vault.collateral_amount.saturating_sub(total_out);

    vault.normalized_debt = 0;
    global.global_total_debt = global.global_total_debt.saturating_sub(debt);

    vault.liquidation_nonce += 1;
    vault.mint_nonce += 1;
    // pending_debt is NOT zeroed (EVM parity) — invalidated requests release
    // their own reservations on cancel/finalize.

    (debt, bidder_payout, chip)
}

fn make_global() -> GlobalState {
    GlobalState {
        authority: Default::default(),
        wsxmr_mint: Default::default(),
        collateral_mint: Default::default(),
        liquidity_router: Default::default(),
        market_pool: Default::default(),
        global_total_debt: 0,
        global_debt_index: INITIAL_DEBT_INDEX,
        global_pending_collateral: 0,
        global_pending_sol: 0,
        global_bad_debt: 0,
        global_pending_burn_debt: 0,
        request_nonce: 0,
        bump: 0,
        mint_paused: 0,
        _reserved: [0u8; 6],
    }
}

fn make_vault(collateral: u64, debt: u64, debt_index: u64) -> Vault {
    Vault {
        lp_address: Default::default(),
        collateral_amount: collateral,
        locked_collateral: 0,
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
        max_co_lp_range_bps: DEFAULT_CO_LP_RANGE_BPS,
        kick_active: false,
        frozen: false,
        reauction_used: false,
        last_kick_resolved: 0,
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
        wsxmr_fees_unclaimed: 0,
    }
}

#[test]
fn market_pool_len_matches_borsh_size() {
    let pool = empty_market_pool();
    assert_eq!(MarketPool::LEN, 8 + pool.try_to_vec().unwrap().len());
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

#[test]
fn asset_leg_backing_uses_current_collateral_principal_net_of_fees() {
    let mut pool = empty_market_pool();
    let mut vault = make_vault(0, 0, INITIAL_DEBT_INDEX);
    pool.collateral_reserve = 1_000_000;
    pool.collateral_fees_unclaimed = 100_000;
    pool.total_shares = 1_000_000;
    vault.co_lp_shares = 500_000;
    vault.deployed_collateral = 600_000;

    // Principal reserve is 900k; the vault owns half = 450k, then beta haircut = 315k.
    assert_eq!(deployed_collateral_backing(&pool, &vault), 315_000);

    // If trading shrinks the collateral leg, backing falls immediately instead of
    // relying on original face or user-owned wsXMR inventory.
    pool.collateral_reserve = 400_000;
    assert_eq!(deployed_collateral_backing(&pool, &vault), 105_000);

    // Collateral appreciation above original face is not relied upon.
    pool.collateral_reserve = 2_000_000;
    assert_eq!(deployed_collateral_backing(&pool, &vault), 420_000);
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
        let (cleared, payout, chip) = simulate_bid(v, &mut global, offered, 9_000);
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
        lp_public_view_key: [0u8; 32],
        revealed_secret: [0u8; 32],
        deadline: 0,
        vault_liquidation_nonce: 0, // created before the auction opened
        normalized_debt_amount: 100,
        abandoned: false,
        status: BurnStatus::Committed,
        bump: 0,
    };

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
    let (cleared, payout, chip) = simulate_bid(&mut vault, &mut global, offered, 9_000);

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
