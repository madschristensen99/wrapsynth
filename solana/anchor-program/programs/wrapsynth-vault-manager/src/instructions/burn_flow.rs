use anchor_lang::prelude::*;
use anchor_spl::token::{Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount};
use anchor_spl::token_2022::{burn as burn_tokens, mint_to, Burn as BurnCpi, MintTo, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::instructions::vault_management::{slash_to_pool, transfer_collateral_signed, vault_key_for};
use crate::state::events::{
    emit_burn_lifecycle, BURN_EVENT_ABANDONED, BURN_EVENT_ABANDONED_EXPIRED, BURN_EVENT_CANCELLED,
    BURN_EVENT_COMMITTED, BURN_EVENT_COMMIT_PARKED, BURN_EVENT_COMPLETED, BURN_EVENT_FORCE_SETTLED,
    BURN_EVENT_MARKET_SETTLED, BURN_EVENT_PROPOSAL_DECLINED, BURN_EVENT_PROPOSED,
    BURN_EVENT_REQUESTED, BURN_EVENT_SECRET_REVEALED, BURN_EVENT_SLASHED,
    BURN_EVENT_SLASH_CLAIM_EXPIRED,
};
use crate::state::{
    ensure_pending_returns, Auction, BurnRequest, BurnStatus, GlobalState, PendingReturns, Vault,
};
use crate::utils::{
    market::{amm_settlement_price, coverage_threshold},
    math::{
        free_collateral, get_actual_debt, normalize_debt, par_lamports,
        pro_rata_redemption_payout, required_lamports,
    },
    is_valid_public_key, mul_verify, verify_public_key,
};

// ─── request_burn ─────────────────────────────────────────────────────────────

pub fn request_burn(
    ctx: Context<RequestBurn>,
    wsxmr_amount: u64,
    claim_commitment: [u8; 32],
    user_public_key: [u8; 32],
    user_view_key: [u8; 32],
    request_id: [u8; 32],
    min_burn_reward_bps: u16,
) -> Result<()> {
    require!(
        claim_commitment != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        user_public_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        user_view_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    // Solana burn payouts use the same secret scalar as spend and view key.
    // Binding the public keys here makes the later user_secret reveal (verified
    // against user_public_key) sufficient for the LP to scan and sweep back a
    // declined or slashed payout; an arbitrary unbound view key would break that
    // recovery path.
    require!(
        user_view_key == user_public_key,
        WrapSynthError::InvalidCommitment
    );
    require!(
        anchor_lang::solana_program::keccak::hash(&user_public_key).0 == claim_commitment,
        WrapSynthError::InvalidCommitment
    );
    // The LP can only pay XMR to a key that is a real prime-order point. Accepting
    // any other bytes lets a requester force an honest LP to miss the proposal
    // deadline and then collect par through force_settle_burn.
    require!(
        is_valid_public_key(&user_public_key),
        WrapSynthError::InvalidCommitment
    );
    require!(wsxmr_amount > 0, WrapSynthError::ZeroAmount);
    require!(
        wsxmr_amount >= MIN_BURN_AMOUNT,
        WrapSynthError::BelowMinimumBurn
    );

    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(
        vault.burn_reward_bps >= min_burn_reward_bps,
        WrapSynthError::SlippageExceeded
    );
    // N1: the interactive burn flow is closed while a liquidation is in progress
    // or frozen — in-flight burns must be a finite set the keeper can clear so the
    // auction can open. Holders of kicked/frozen vaults exit through `redeem_par`,
    // an atomic same-transaction par redemption that leaves nothing in flight.
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        ctx.accounts.user.key(),
        ctx.bumps.user_pending_returns,
    )?;

    let threshold = coverage_threshold(&mut ctx.accounts.market_pool, vault)?;
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );
    let amm_price_at_request =
        amm_settlement_price(&mut ctx.accounts.market_pool)?.unwrap_or(0);

    if vault.min_burn_amount > 0 {
        require!(
            wsxmr_amount >= vault.min_burn_amount,
            WrapSynthError::BelowMinimumBurn
        );
    }
    require!(
        vault.active_burn_count < MAX_BURN_REQUESTS_PER_VAULT,
        WrapSynthError::MaxBurnRequestsReached
    );

    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;

    // M1: Burn cannot exceed the vault's own debt. Debt is NOT reduced here —
    // it is reduced only at settlement (finalize, slash, force_settle, abort).
    // This eliminates the class of index-shift debt inflation bugs that would
    // occur if debt were reduced and then restored on cancel/abort.
    let actual_debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    // Burn slots are scarce, so each must carry its share of the vault's debt.
    // Occupying every slot then takes the whole debt, not 50 dust requests.
    require!(
        wsxmr_amount >= actual_debt / MAX_BURN_REQUESTS_PER_VAULT as u64,
        WrapSynthError::BelowMinimumBurn
    );
    let cumulative_burn_debt = vault
        .pending_burn_debt
        .checked_add(wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;
    let cumulative_reserved = cumulative_burn_debt
        .checked_add(vault.abandoned_burn_debt)
        .ok_or(WrapSynthError::MathOverflow)?;
    require!(
        cumulative_reserved <= actual_debt,
        WrapSynthError::BurnExceedsVaultDebt
    );

    // Par-sized lock: slash/force-settle must be able to pay full par even when
    // most backing is deployed in co-LP. The request is rejected unless enough
    // IDLE collateral covers 1.3× the burn's par value plus reward; the LP must
    // recall co-LP liquidity first instead of shifting the shortfall to burners.
    let free = free_collateral(vault);
    let par_collateral = par_lamports(wsxmr_amount, threshold);
    let collateral_to_lock = ((par_collateral as u128)
        .saturating_mul(BURN_LOCK_MULTIPLIER_BPS as u128)
        / BPS_DENOMINATOR as u128)
        .min(u64::MAX as u128) as u64;

    let reward_collateral = ((par_collateral as u128)
        .checked_mul(vault.burn_reward_bps as u128)
        .unwrap_or(u128::MAX)
        / BPS_DENOMINATOR as u128)
        .min(u64::MAX as u128) as u64;
    let total_lock = collateral_to_lock
        .checked_add(reward_collateral)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Total collateral model: collateral_amount = total (locked included), so
    // available = collateral_amount - locked_collateral.
    let available_collateral = free;
    require!(
        available_collateral >= total_lock,
        WrapSynthError::InsufficientCollateral
    );

    // Remaining free collateral must still back pending mints at the vault's
    // declared threshold.
    let remaining_free = available_collateral - total_lock;
    if vault.pending_debt > 0 {
        require!(
            remaining_free >= required_lamports(vault.pending_debt, threshold),
            WrapSynthError::InsufficientCollateral
        );
    }

    // Request IDs are client-chosen unique identifiers. The PDA `init` constraint
    // is the replay/collision check; there is no shared global nonce that another
    // user can use to jam unrelated requests in the same slot (M4).
    require!(request_id != [0u8; 32], WrapSynthError::InvalidBurnRequest);

    // Burn the user's wsXMR before any state or collateral is reserved. There is
    // deliberately no router exemption: every burn request must be fully backed
    // by destroyed wsXMR.
    let cpi_ctx = CpiContext::new(
        ctx.accounts.token_program.to_account_info(),
        BurnCpi {
            mint: ctx.accounts.wsxmr_mint.to_account_info(),
            from: ctx.accounts.user_wsxmr_ata.to_account_info(),
            authority: ctx.accounts.user.to_account_info(),
        },
    );
    burn_tokens(cpi_ctx, wsxmr_amount)?;

    // B1: Total collateral model — never subtract from collateral_amount when locking
    let vault = &mut ctx.accounts.vault;
    vault.locked_collateral = vault
        .locked_collateral
        .checked_add(total_lock)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.burn_locked_collateral = vault
        .burn_locked_collateral
        .checked_add(total_lock)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.active_burn_count = vault
        .active_burn_count
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.pending_burn_debt = cumulative_burn_debt;

    let global = &mut ctx.accounts.global_state.load_mut()?;
    global.global_pending_burn_debt = global
        .global_pending_burn_debt
        .checked_add(wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;

    let clock = Clock::get()?;
    let burn_req = &mut ctx.accounts.burn_request;
    burn_req.request_id = request_id;
    burn_req.user = ctx.accounts.user.key();
    burn_req.lp_vault = ctx.accounts.vault.key();
    burn_req.wsxmr_amount = wsxmr_amount;
    burn_req.xmr_amount = wsxmr_amount * XMR_TO_WSXMR_DIVISOR;
    burn_req.locked_collateral = collateral_to_lock;
    burn_req.reward_collateral = reward_collateral;
    burn_req.user_claim_commitment = claim_commitment;
    burn_req.user_public_key = user_public_key;
    burn_req.user_view_key = user_view_key;
    burn_req.threshold_at_request = threshold;
    burn_req.secret_hash = [0u8; 32];
    burn_req.lp_public_spend_key = [0u8; 32];
    burn_req.reserved_lp_public_view_key = [0u8; 32];
    burn_req.revealed_secret = [0u8; 32];
    burn_req.user_secret = [0u8; 32];
    burn_req.auction_slash_claim = 0;
    burn_req.deadline = clock.unix_timestamp + ctx.accounts.vault.burn_timeout_seconds;
    burn_req.vault_liquidation_nonce = ctx.accounts.vault.liquidation_nonce;
    burn_req.normalized_debt_amount = 0;
    burn_req.abandoned = false;
    burn_req.status = BurnStatus::Requested;
    burn_req.bump = ctx.bumps.burn_request;
    burn_req.amm_price_at_request = amm_price_at_request;
    emit_burn_lifecycle(burn_req, BURN_EVENT_REQUESTED);

    msg!(
        "Burn requested: {:?} for {} wsXMR",
        request_id,
        wsxmr_amount
    );
    Ok(())
}

// ─── redeem_par (atomic liquidation redemption, N1/N2) ───────────────────────

/// Atomic par redemption for holders of a kicked or frozen vault. Unlike the
/// interactive burn flow this leaves nothing in flight: the wsXMR burn, the par
/// collateral payout and the debt reduction all happen in one transaction, so
/// redemptions can never block open_auction/resolve_kick/backstop (N1). For a
/// live kick, redemptions open only after `open_auction`, preserving the LP's
/// grace cure and letting permissionless unwinds land first (M6). The payout
/// then shrinks `offered_collateral` by the
/// same amount so collateral is never promised to both a redeemer and a bidder
/// (N2). Redemptions are first-come-first-served against the vault's free
/// collateral; in-flight burn locks remain senior.
pub fn redeem_par(ctx: Context<RedeemPar>, wsxmr_amount: u64) -> Result<()> {
    require!(wsxmr_amount > 0, WrapSynthError::ZeroAmount);
    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(
        vault.kick_active || vault.frozen,
        WrapSynthError::InvalidStatus
    );

    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let actual_debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    require!(actual_debt > 0, WrapSynthError::InsufficientDebt);
    // In-flight interactive burns reserve the right to settle the same debt.
    // Redemptions must not consume that reservation ahead of them; otherwise a
    // burn can later settle into zero remaining debt while still paying its par
    // collateral, making the LP pay for the same obligation twice.
    let redeemable_debt = actual_debt
        .saturating_sub(vault.pending_burn_debt)
        .saturating_sub(vault.abandoned_burn_debt);
    require!(
        wsxmr_amount <= redeemable_debt,
        WrapSynthError::BurnExceedsVaultDebt
    );

    let threshold = coverage_threshold(&mut ctx.accounts.market_pool, vault)?;
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );

    let free = free_collateral(vault);

    // C1/H1: liquidation exit is pro-rata, never a premium claim at the
    // coverage threshold. A holder may receive at most their share of the
    // vault's currently redeemable backing. This makes a self-inflicted kick
    // economically useless: repeating redemptions cannot extract more than
    // backing/debt, and the last base unit of debt is backed by the last pro-rata
    // collateral instead of leaving bad debt behind.
    let mut redeemable_collateral = free;
    let auction_opened = if vault.kick_active {
        // The auction account is mandatory while a kick is live: omitting it
        // would let redemptions draw on collateral already offered to bidders.
        require!(ctx.accounts.auction.is_some(), WrapSynthError::InvalidValue);
        let auction = ctx.accounts.auction.as_ref().unwrap();
        require!(auction.active, WrapSynthError::NoActiveKick);
        require!(
            auction.vault == vault_key_for(vault),
            WrapSynthError::InvalidValue
        );
        // M6: the LP's cure window and the permissionless co-LP unwind must
        // complete before holders can exit. Opening redemptions only after
        // open_auction prevents a same-block kick+redeem from paying the LP's
        // surplus to fast redeemers ahead of the cure/unwind ordering.
        require!(auction.auction_opened, WrapSynthError::RedemptionNotOpen);
        redeemable_collateral = redeemable_collateral.min(auction.offered_collateral);
        true
    } else {
        false
    };
    let payout = pro_rata_redemption_payout(
        wsxmr_amount,
        actual_debt,
        redeemable_collateral,
        threshold,
    );
    require!(payout > 0, WrapSynthError::InsufficientCollateral);
    require!(free >= payout, WrapSynthError::InsufficientCollateral);

    // N2: once the auction has opened, every redemption shrinks the bidder
    // offering 1:1. The bid instruction always settles against the CURRENT
    // offered collateral and CURRENT debt, so neither side is ever over-promised.
    if auction_opened {
        let auction = ctx.accounts.auction.as_mut().unwrap();
        auction.offered_collateral = auction.offered_collateral.saturating_sub(payout);
    }

    // Burn the holder's wsXMR.
    burn_tokens(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            BurnCpi {
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
                from: ctx.accounts.user_wsxmr_ata.to_account_info(),
                authority: ctx.accounts.user.to_account_info(),
            },
        ),
        wsxmr_amount,
    )?;

    // Reduce debt immediately — there is no pending state to reconcile later.
    let normalized_burn = normalize_debt(wsxmr_amount, global_debt_index).min(vault.normalized_debt);
    vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_burn);
    {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        global.global_total_debt = global
            .global_total_debt
            .saturating_sub(get_actual_debt(normalized_burn, global_debt_index));
    }

    // Pay par collateral directly to the redeemer.
    vault.collateral_amount = vault
        .collateral_amount
        .checked_sub(payout)
        .ok_or(WrapSynthError::InsufficientCollateral)?;
    let seeds: &[&[u8]] = &[VAULT_SEED, vault.lp_address.as_ref(), &[vault.bump]];
    transfer_collateral_signed(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.user_collateral_ata.to_account_info(),
        &vault_account_info,
        seeds,
        payout,
        COLLATERAL_TOKEN_DECIMALS,
    )?;

    // A full redemption of a frozen vault's debt unfreezes it, mirroring repay_debt.
    if vault.frozen && vault.normalized_debt == 0 {
        vault.frozen = false;
    }

    msg!(
        "Par redemption on vault {}: {} wsXMR burned, {} collateral paid",
        vault.lp_address,
        wsxmr_amount,
        payout
    );
    Ok(())
}

// ─── propose_hash ─────────────────────────────────────────────────────────────

pub fn propose_hash(
    ctx: Context<ProposeHash>,
    secret_hash: [u8; 32],
    lp_public_spend_key: [u8; 32],
) -> Result<()> {
    require!(secret_hash != [0u8; 32], WrapSynthError::InvalidSecret);
    require!(
        lp_public_spend_key != [0u8; 32],
        WrapSynthError::InvalidCommitment
    );
    require!(
        anchor_lang::solana_program::keccak::hash(&lp_public_spend_key).0 == secret_hash,
        WrapSynthError::InvalidCommitment
    );
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Requested,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.lp.key() == ctx.accounts.vault.lp_address,
        WrapSynthError::Unauthorized
    );
    require!(
        request.vault_liquidation_nonce == ctx.accounts.vault.liquidation_nonce,
        WrapSynthError::BurnInvalidatedByLiquidation
    );
    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.deadline,
        WrapSynthError::DeadlineExpired
    );
    // Already provided
    require!(
        request.lp_public_spend_key == [0u8; 32],
        WrapSynthError::InvalidStatus
    );

    request.secret_hash = secret_hash;
    request.lp_public_spend_key = lp_public_spend_key;
    // Burn payout addresses intentionally use only the user's view key. The
    // legacy lp-public-view-key storage slot stays zeroed/reserved rather than
    // accepting a meaningless unchecked key.
    request.reserved_lp_public_view_key = [0u8; 32];
    request.status = BurnStatus::Proposed;
    request.deadline = clock.unix_timestamp + BURN_COMMIT_TIMEOUT;
    emit_burn_lifecycle(request, BURN_EVENT_PROPOSED);
    msg!("Hash proposed for burn: {:?}", request.request_id);
    Ok(())
}

// ─── confirm_monero_lock ──────────────────────────────────────────────────────

pub fn confirm_monero_lock(ctx: Context<ConfirmMoneroLock>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Proposed,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.user.key() == request.user,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.deadline,
        WrapSynthError::DeadlineExpired
    );
    request.deadline = clock.unix_timestamp + BURN_COMMIT_TIMEOUT;
    request.status = BurnStatus::Committed;
    emit_burn_lifecycle(request, BURN_EVENT_COMMITTED);
    msg!("Monero lock confirmed, deadline: {}", request.deadline);
    Ok(())
}

// ─── reveal_burn_secret ───────────────────────────────────────────────────────

pub fn reveal_burn_secret(ctx: Context<RevealBurnSecret>, secret: [u8; 32]) -> Result<()> {
    require!(secret != [0u8; 32], WrapSynthError::InvalidSecret);
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Committed,
        WrapSynthError::InvalidStatus
    );
    require!(
        request.revealed_secret == [0u8; 32],
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.deadline + BURN_FINALIZE_GRACE + SECRET_RACE_GRACE,
        WrapSynthError::DeadlineExpired
    );

    // Pure Ed25519 verification — no oracle, no yield sync, no vault state. The
    // secret is stored on-chain; settle_burn reads it from storage so the secret
    // never appears in the calldata of a tx that can revert on vault state
    // (mirrors the EVM revealBurnSecret/settleBurn split).
    require!(
        mul_verify(&secret, &request.secret_hash),
        WrapSynthError::InvalidSecret
    );

    request.revealed_secret = secret;
    emit_burn_lifecycle(request, BURN_EVENT_SECRET_REVEALED);
    msg!("Burn secret revealed: {:?}", request.request_id);
    Ok(())
}

// ─── settle_burn ──────────────────────────────────────────────────────────────

pub fn settle_burn(ctx: Context<SettleBurn>) -> Result<()> {
    let vault_account_info = ctx.accounts.vault.to_account_info();
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Committed,
        WrapSynthError::InvalidStatus
    );
    require!(
        request.revealed_secret != [0u8; 32],
        WrapSynthError::InvalidStatus
    );
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        request.user,
        ctx.bumps.user_pending_returns,
    )?;

    settle_burn_internal(
        request,
        &mut ctx.accounts.vault,
        &mut *ctx.accounts.global_state.load_mut()?,
        &vault_account_info,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_token_program,
        &mut ctx.accounts.user_pending_returns,
    )
}

// ─── finalize_burn ────────────────────────────────────────────────────────────

pub fn finalize_burn(ctx: Context<FinalizeBurn>, secret: [u8; 32]) -> Result<()> {
    require!(secret != [0u8; 32], WrapSynthError::InvalidSecret);
    let vault_account_info = ctx.accounts.vault.to_account_info();
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Committed,
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp < request.deadline + BURN_FINALIZE_GRACE + SECRET_RACE_GRACE,
        WrapSynthError::DeadlineExpired
    );

    // Ed25519 secret verification: compute_commitment(secret) == secret_hash
    require!(
        mul_verify(&secret, &request.secret_hash),
        WrapSynthError::InvalidSecret
    );
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        request.user,
        ctx.bumps.user_pending_returns,
    )?;

    request.revealed_secret = secret;
    settle_burn_internal(
        request,
        &mut ctx.accounts.vault,
        &mut *ctx.accounts.global_state.load_mut()?,
        &vault_account_info,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_token_program,
        &mut ctx.accounts.user_pending_returns,
    )
}

/// Shared settlement for settle_burn and finalize_burn — releases the collateral
/// reservation, pays the burn reward to the user, and reduces vault debt.
/// Caller must have verified status == Committed and revealed_secret != 0.
#[allow(clippy::too_many_arguments)]
fn settle_burn_internal<'a>(
    request: &mut BurnRequest,
    vault: &mut Vault,
    global: &mut GlobalState,
    vault_account: &AccountInfo<'a>,
    vault_collateral_escrow: &AccountInfo<'a>,
    collateral_mint: &AccountInfo<'a>,
    collateral_escrow: &AccountInfo<'a>,
    collateral_token_program: &Program<'a, Token>,
    user_pending_returns: &mut PendingReturns,
) -> Result<()> {
    // EVM _settleBurn parity: the reward is paid as locked at request time —
    // no health cap, no price read.
    let safe_reward = request.reward_collateral;
    let total_unlock = request.locked_collateral + request.reward_collateral;

    // Total collateral model: release the reservation, AND remove the paid-out
    // reward from vault equity (it leaves the vault to the holder).
    if vault.locked_collateral < total_unlock {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.locked_collateral -= total_unlock;
    crate::utils::math::release_burn_lock(vault, total_unlock);

    if vault.collateral_amount < safe_reward {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.collateral_amount -= safe_reward;

    // Debt reduction happens here at settlement, not at request time
    let normalized_burn = normalize_debt(request.wsxmr_amount, global.global_debt_index);
    let normalized_burn = normalized_burn.min(vault.normalized_debt);
    vault.normalized_debt -= normalized_burn;
    request.normalized_debt_amount = normalized_burn;
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));

    if global.global_pending_burn_debt < request.wsxmr_amount {
        global.global_pending_burn_debt = 0;
    } else {
        global.global_pending_burn_debt -= request.wsxmr_amount;
    }

    if safe_reward > 0 {
        user_pending_returns.collateral_amount = user_pending_returns
            .collateral_amount
            .checked_add(safe_reward)
            .ok_or(WrapSynthError::MathOverflow)?;
        global.global_pending_collateral = global
            .global_pending_collateral
            .checked_add(safe_reward)
            .ok_or(WrapSynthError::MathOverflow)?;
        // Move the reward into the program pool so the credit is backed.
        // global_state is not touched by this CPI (vault PDA signs), so the
        // outstanding global borrow is fine.
        slash_to_pool(
            vault,
            vault_account,
            vault_collateral_escrow,
            collateral_mint,
            collateral_escrow,
            collateral_token_program,
            safe_reward,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
    request.status = BurnStatus::Completed;
    emit_burn_lifecycle(request, BURN_EVENT_COMPLETED);
    msg!(
        "Burn finalized: {:?}, reward: {}",
        request.request_id,
        safe_reward
    );
    Ok(())
}

// ─── claim_slashed_collateral ─────────────────────────────────────────────────

pub fn claim_slashed_collateral(
    ctx: Context<ClaimSlashedCollateral>,
    user_secret: [u8; 32],
) -> Result<()> {
    require!(user_secret != [0u8; 32], WrapSynthError::InvalidUserSecret);

    let request = &mut ctx.accounts.burn_request;
    let auction_claim = request.status == BurnStatus::Slashed && request.auction_slash_claim > 0;
    require!(
        auction_claim || request.status == BurnStatus::Committed,
        WrapSynthError::InvalidStatus
    );
    // If the LP already revealed, the burn is settleable — slashing would
    // double-pay the user (XMR via the public secret + collateral). Route to settle.
    require!(
        request.revealed_secret == [0u8; 32],
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.user.key() == request.user,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    if !auction_claim {
        require!(
            clock.unix_timestamp >= request.deadline + BURN_FINALIZE_GRACE + SECRET_RACE_GRACE,
            WrapSynthError::DeadlineNotExpired
        );
    }

    // Verify userSecret corresponds to the stored userPublicKey (compressed
    // Ed25519 point) — the user must reveal their Monero spend key half so the
    // LP can combine it with their own and sweep the shared XMR back.
    require!(
        verify_public_key(&user_secret, &request.user_public_key),
        WrapSynthError::InvalidUserSecret
    );
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        ctx.accounts.user.key(),
        ctx.bumps.user_pending_returns,
    )?;
    request.user_secret = user_secret;
    request.deadline = Clock::get()?.unix_timestamp;

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let global = &mut ctx.accounts.global_state.load_mut()?;

    if auction_claim {
        // Auction-time resolution already reduced debt and released all other
        // lock components. Exactly auction_slash_claim stayed locked so the
        // secret-gated claim remains backed and is excluded from auction proceeds.
        let user_payout = request.auction_slash_claim;
        request.auction_slash_claim = 0;
        require!(
            vault.locked_collateral >= user_payout && vault.collateral_amount >= user_payout,
            WrapSynthError::InsufficientCollateral
        );
        vault.locked_collateral -= user_payout;
        vault.collateral_amount -= user_payout;
        if user_payout > 0 {
            ctx.accounts.user_pending_returns.collateral_amount = ctx
                .accounts
                .user_pending_returns
                .collateral_amount
                .checked_add(user_payout)
                .ok_or(WrapSynthError::MathOverflow)?;
            global.global_pending_collateral = global
                .global_pending_collateral
                .checked_add(user_payout)
                .ok_or(WrapSynthError::MathOverflow)?;
            slash_to_pool(
                vault,
                &vault_account_info,
                &ctx.accounts.vault_collateral_escrow.to_account_info(),
                &ctx.accounts.collateral_mint.to_account_info(),
                &ctx.accounts.collateral_escrow.to_account_info(),
                &ctx.accounts.collateral_token_program,
                user_payout,
                COLLATERAL_TOKEN_DECIMALS,
            )?;
        }
        emit_burn_lifecycle(request, BURN_EVENT_SLASHED);
        msg!(
            "Auction burn slash claimed for {:?}: {} collateral",
            request.request_id,
            user_payout
        );
        return Ok(());
    }

    // Par-capped slash: user receives min(par, locked) — NO reward, since the LP
    // never completed the burn. Par is fixed at request time via the vault's
    // threshold snapshot (threshold_at_request) — no price read (EVM parity).
    let par_collateral = par_lamports(request.wsxmr_amount, request.threshold_at_request);

    let mut user_payout = par_collateral.min(request.locked_collateral);
    if user_payout > vault.collateral_amount {
        user_payout = vault.collateral_amount;
    }

    let total_lock = request.locked_collateral + request.reward_collateral;

    // Total collateral model: release the reservation, AND remove the paid-out
    // amount (par only) from vault equity. The reward stays in the vault — the
    // LP never completed the burn, so no reward is earned.
    if vault.locked_collateral < total_lock {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.locked_collateral -= total_lock;
    crate::utils::math::release_burn_lock(vault, total_lock);

    if vault.collateral_amount < user_payout {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.collateral_amount -= user_payout;

    // Debt reduction happens here at settlement
    let normalized_burn = normalize_debt(request.wsxmr_amount, global.global_debt_index);
    let normalized_burn = normalized_burn.min(vault.normalized_debt);
    vault.normalized_debt -= normalized_burn;
    request.normalized_debt_amount = normalized_burn;
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));

    if global.global_pending_burn_debt < request.wsxmr_amount {
        global.global_pending_burn_debt = 0;
    } else {
        global.global_pending_burn_debt -= request.wsxmr_amount;
    }

    if user_payout > 0 {
        ctx.accounts.user_pending_returns.collateral_amount = ctx
            .accounts
            .user_pending_returns
            .collateral_amount
            .checked_add(user_payout)
            .ok_or(WrapSynthError::MathOverflow)?;
        global.global_pending_collateral = global
            .global_pending_collateral
            .checked_add(user_payout)
            .ok_or(WrapSynthError::MathOverflow)?;
        slash_to_pool(
            vault,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            user_payout,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
    // Same holder-exit stress signal as force_settle_burn: the LP failed to
    // complete an interactive burn and the user had to claim collateral instead.
    vault.last_forced_exit_at = clock.unix_timestamp;
    request.status = BurnStatus::Slashed;
    emit_burn_lifecycle(request, BURN_EVENT_SLASHED);
    msg!(
        "Collateral slashed for burn {:?}: {} par-capped payout",
        request.request_id,
        user_payout
    );
    Ok(())
}

// ─── abort_burn ───────────────────────────────────────────────────────────────

pub fn abort_burn(ctx: Context<AbortBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Requested,
        WrapSynthError::InvalidStatus
    );
    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.deadline,
        WrapSynthError::DeadlineNotExpired
    );
    // The refund always goes to the requester's own token account, so once their
    // exclusive choice window has passed anyone may free the slot and the lock.
    require!(
        ctx.accounts.caller.key() == request.user
            || clock.unix_timestamp >= request.deadline + BURN_CHOICE_WINDOW,
        WrapSynthError::Unauthorized
    );

    let vault = &mut ctx.accounts.vault;
    // No liquidation-nonce gate: a live Requested burn's lock can never have
    // been consumed by liquidation (open_auction requires active_burn_count ==
    // 0 and resolve_burn_for_auction requires a nonce match), so skipping the
    // release after a nonce bump would strand the collateral permanently.
    let total_lock = request.locked_collateral + request.reward_collateral;
    if vault.locked_collateral < total_lock {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.locked_collateral -= total_lock;
    crate::utils::math::release_burn_lock(vault, total_lock);

    // Scope the zero-copy mutable borrow: the same GlobalState account is the
    // mint authority in the CPI below and must not still be borrowed there.
    let gs_bump = {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        if global.global_pending_burn_debt < request.wsxmr_amount {
            global.global_pending_burn_debt = 0;
        } else {
            global.global_pending_burn_debt -= request.wsxmr_amount;
        }
        global.bump
    };

    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);

    // Restore wsXMR to holder
    let gs_info = ctx.accounts.global_state.to_account_info();
    let seeds: &[&[u8]] = &[GLOBAL_STATE_SEED, &[gs_bump]];
    let signer_seeds = &[seeds];
    let cpi_ctx = CpiContext::new_with_signer(
        ctx.accounts.token_program.to_account_info(),
        MintTo {
            mint: ctx.accounts.wsxmr_mint.to_account_info(),
            to: ctx.accounts.user_wsxmr_ata.to_account_info(),
            authority: gs_info,
        },
        signer_seeds,
    );
    mint_to(cpi_ctx, request.wsxmr_amount)?;

    request.status = BurnStatus::Cancelled;
    emit_burn_lifecycle(request, BURN_EVENT_CANCELLED);
    msg!("Burn aborted: {:?}", request.request_id);
    Ok(())
}

// ─── force_settle_burn ────────────────────────────────────────────────────────

pub fn force_settle_burn(ctx: Context<ForceSettleBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Requested,
        WrapSynthError::InvalidStatus
    );
    require!(
        ctx.accounts.caller.key() == request.user,
        WrapSynthError::Unauthorized
    );

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.deadline,
        WrapSynthError::DeadlineNotExpired
    );

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let global = &mut ctx.accounts.global_state.load_mut()?;
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        request.user,
        ctx.bumps.user_pending_returns,
    )?;

    // Par-capped settlement: user receives min(par, locked) — no reward, since
    // the LP never proposed. Unlike abort_burn, this pays collateral instead of
    // restoring wsXMR (user prefers collateral over getting wsXMR back). Par is
    // fixed at the request's threshold snapshot — no price read (EVM parity).
    let par_collateral = par_lamports(request.wsxmr_amount, request.threshold_at_request);

    let user_base = par_collateral.min(request.locked_collateral);
    let total_lock = request.locked_collateral + request.reward_collateral;

    if vault.locked_collateral < total_lock {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.locked_collateral -= total_lock;
    crate::utils::math::release_burn_lock(vault, total_lock);
    if vault.collateral_amount < user_base {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.collateral_amount -= user_base;

    // Debt reduction happens here at settlement
    let normalized_burn = normalize_debt(request.wsxmr_amount, global.global_debt_index);
    let normalized_burn = normalized_burn.min(vault.normalized_debt);
    vault.normalized_debt -= normalized_burn;
    request.normalized_debt_amount = normalized_burn;
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));

    if global.global_pending_burn_debt < request.wsxmr_amount {
        global.global_pending_burn_debt = 0;
    } else {
        global.global_pending_burn_debt -= request.wsxmr_amount;
    }

    // Pay par value to holder (no reward for force-settle)
    if user_base > 0 {
        ctx.accounts.user_pending_returns.collateral_amount = ctx
            .accounts
            .user_pending_returns
            .collateral_amount
            .checked_add(user_base)
            .ok_or(WrapSynthError::MathOverflow)?;
        global.global_pending_collateral = global
            .global_pending_collateral
            .checked_add(user_base)
            .ok_or(WrapSynthError::MathOverflow)?;
        slash_to_pool(
            vault,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            user_base,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
    // H1: a force-settled holder exit is objective evidence that the LP is not
    // servicing redemptions. For the next recall window, anyone may unwind this
    // vault's co-LP positions once idle collateral falls below the redemption floor.
    vault.last_forced_exit_at = clock.unix_timestamp;
    request.status = BurnStatus::Slashed;
    emit_burn_lifecycle(request, BURN_EVENT_FORCE_SETTLED);
    msg!(
        "Burn force-settled: {:?}, payout: {}",
        request.request_id,
        user_base
    );
    Ok(())
}

// ─── resolve_declined_proposal ────────────────────────────────────────────────

pub fn resolve_declined_proposal(
    ctx: Context<ResolveDeclinedProposal>,
    user_secret: [u8; 32],
) -> Result<()> {
    require!(user_secret != [0u8; 32], WrapSynthError::InvalidUserSecret);

    let request = &mut ctx.accounts.burn_request;
    let late_claim = request.abandoned;
    if late_claim {
        // LP already abandoned — collateral/debt settled, only the wsXMR claim remains.
        require!(
            request.status == BurnStatus::Cancelled,
            WrapSynthError::InvalidStatus
        );
    } else {
        require!(
            request.status == BurnStatus::Proposed,
            WrapSynthError::InvalidStatus
        );
        // The requester may prefer collateral (settle_declined_at_market). Anyone
        // who saw their secret in an unlanded transaction must not choose for them.
        require!(
            ctx.accounts.caller.key() == request.user,
            WrapSynthError::Unauthorized
        );
    }

    let clock = Clock::get()?;
    require!(
        clock.unix_timestamp >= request.deadline,
        WrapSynthError::DeadlineNotExpired
    );

    // Verify userSecret corresponds to the stored userPublicKey (compressed
    // Ed25519 point) — the refund always costs a key-half reveal so the LP can
    // sweep the shared XMR back, preserving atomicity.
    require!(
        verify_public_key(&user_secret, &request.user_public_key),
        WrapSynthError::InvalidUserSecret
    );
    request.user_secret = user_secret;
    request.deadline = clock.unix_timestamp;

    if !late_claim {
        let vault = &mut ctx.accounts.vault;
        // No liquidation-nonce gate (same reasoning as abort_burn): the lock
        // of a live Proposed burn is never consumed by liquidation, so the
        // release must always run or it strands collateral permanently.
        let total_lock = request.locked_collateral + request.reward_collateral;
        if vault.locked_collateral < total_lock {
            return err!(WrapSynthError::InsufficientCollateral);
        }
        vault.locked_collateral -= total_lock;
        crate::utils::math::release_burn_lock(vault, total_lock);

        let global = &mut ctx.accounts.global_state.load_mut()?;
        if global.global_pending_burn_debt < request.wsxmr_amount {
            global.global_pending_burn_debt = 0;
        } else {
            global.global_pending_burn_debt -= request.wsxmr_amount;
        }

        vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
        vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
        request.status = BurnStatus::Cancelled;
        emit_burn_lifecycle(request, BURN_EVENT_PROPOSAL_DECLINED);
    } else {
        // Clear the flag so the late claim cannot execute twice.
        ctx.accounts.vault.abandoned_burn_debt = ctx
            .accounts
            .vault
            .abandoned_burn_debt
            .saturating_sub(request.wsxmr_amount);
        request.abandoned = false;
        emit_burn_lifecycle(request, BURN_EVENT_PROPOSAL_DECLINED);
    }

    // Restore wsXMR to holder
    let gs_bump = ctx.accounts.global_state.load()?.bump;
    let gs_info = ctx.accounts.global_state.to_account_info();
    let seeds: &[&[u8]] = &[GLOBAL_STATE_SEED, &[gs_bump]];
    let signer_seeds = &[seeds];
    let cpi_ctx = CpiContext::new_with_signer(
        ctx.accounts.token_program.to_account_info(),
        MintTo {
            mint: ctx.accounts.wsxmr_mint.to_account_info(),
            to: ctx.accounts.user_wsxmr_ata.to_account_info(),
            authority: gs_info,
        },
        signer_seeds,
    );
    mint_to(cpi_ctx, request.wsxmr_amount)?;

    msg!("Burn proposal declined: {:?}", request.request_id);
    Ok(())
}

// ─── settle_declined_at_market ────────────────────────────────────────────────

/// Requester's alternative to resolve_declined_proposal: take vault collateral at
/// the AMM price instead of getting wsXMR back. Without it an LP could propose,
/// never pay XMR, and block redemption forever at no cost.
///
/// The requester reveals `user_secret`, so an LP that did pay can sweep its XMR
/// back. The price is the lower of the request-time and current AMM averages, which
/// leaves no free option on price moves; if the pool has since been emptied the
/// request-time price stands, so pulling liquidity cannot cancel this exit.
pub fn settle_declined_at_market(
    ctx: Context<SettleDeclinedAtMarket>,
    user_secret: [u8; 32],
) -> Result<()> {
    require!(user_secret != [0u8; 32], WrapSynthError::InvalidUserSecret);
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Proposed,
        WrapSynthError::InvalidStatus
    );
    let now = Clock::get()?.unix_timestamp;
    require!(now >= request.deadline, WrapSynthError::DeadlineNotExpired);
    require!(
        verify_public_key(&user_secret, &request.user_public_key),
        WrapSynthError::InvalidUserSecret
    );
    require!(
        request.amm_price_at_request > 0,
        WrapSynthError::MarketNotActive
    );
    let price = amm_settlement_price(&mut ctx.accounts.market_pool)?
        .unwrap_or(u128::MAX)
        .min(request.amm_price_at_request);
    let at_market = ((par_lamports(request.wsxmr_amount, price) as u128)
        * (BPS_DENOMINATOR - DECLINED_SETTLEMENT_HAIRCUT_BPS) as u128
        / BPS_DENOMINATOR as u128) as u64;
    let payout = at_market
        .min(par_lamports(request.wsxmr_amount, request.threshold_at_request))
        .min(request.locked_collateral);
    require!(payout > 0, WrapSynthError::ZeroAmount);

    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let global = &mut ctx.accounts.global_state.load_mut()?;
    release_burn_slot(request, vault, global, 0)?;
    vault.collateral_amount = vault
        .collateral_amount
        .checked_sub(payout)
        .ok_or(WrapSynthError::InsufficientCollateral)?;

    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        request.user,
        ctx.bumps.user_pending_returns,
    )?;
    ctx.accounts.user_pending_returns.collateral_amount = ctx
        .accounts
        .user_pending_returns
        .collateral_amount
        .checked_add(payout)
        .ok_or(WrapSynthError::MathOverflow)?;
    global.global_pending_collateral = global
        .global_pending_collateral
        .checked_add(payout)
        .ok_or(WrapSynthError::MathOverflow)?;
    slash_to_pool(
        vault,
        &vault_account_info,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_token_program,
        payout,
        COLLATERAL_TOKEN_DECIMALS,
    )?;

    request.user_secret = user_secret;
    request.deadline = now;
    request.status = BurnStatus::Slashed;
    emit_burn_lifecycle(request, BURN_EVENT_MARKET_SETTLED);
    msg!("Declined burn settled at AMM price {}: {} collateral", price, payout);
    Ok(())
}

/// Settle an in-flight burn's debt and free its slot and lock, keeping `keep_locked`
/// collateral reserved for a later claim. Caller moves any payout and sets status.
fn release_burn_slot(
    request: &mut BurnRequest,
    vault: &mut Vault,
    global: &mut GlobalState,
    keep_locked: u64,
) -> Result<()> {
    let total_lock = request
        .locked_collateral
        .checked_add(request.reward_collateral)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.locked_collateral = vault
        .locked_collateral
        .checked_sub(total_lock)
        .and_then(|v| v.checked_add(keep_locked))
        .ok_or(WrapSynthError::InsufficientCollateral)?;
    crate::utils::math::release_burn_lock(vault, total_lock);

    let normalized_burn = normalize_debt(request.wsxmr_amount, global.global_debt_index)
        .min(vault.normalized_debt);
    vault.normalized_debt -= normalized_burn;
    request.normalized_debt_amount = normalized_burn;
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));
    global.global_pending_burn_debt = global
        .global_pending_burn_debt
        .saturating_sub(request.wsxmr_amount);
    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
    Ok(())
}

// ─── park_expired_commit / expire_slash_claim ─────────────────────────────────

/// Permissionless cleanup for a committed burn the LP never revealed and whose
/// requester has not claimed. Frees the slot and the excess lock but keeps the
/// requester's par claim reserved; they still collect it through
/// claim_slashed_collateral. Same outcome as resolve_burn_for_auction, without a kick.
pub fn park_expired_commit(ctx: Context<CleanUpBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Committed && request.revealed_secret == [0u8; 32],
        WrapSynthError::InvalidStatus
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= request.deadline + BURN_FINALIZE_GRACE + BURN_CHOICE_WINDOW,
        WrapSynthError::DeadlineNotExpired
    );
    let claim = par_lamports(request.wsxmr_amount, request.threshold_at_request)
        .min(request.locked_collateral);
    let vault = &mut ctx.accounts.vault;
    let global = &mut ctx.accounts.global_state.load_mut()?;
    release_burn_slot(request, vault, global, claim)?;
    vault.last_forced_exit_at = now;
    request.auction_slash_claim = claim;
    request.status = BurnStatus::Slashed;
    emit_burn_lifecycle(request, BURN_EVENT_COMMIT_PARKED);
    msg!("Committed burn parked: {} collateral reserved for claim", claim);
    Ok(())
}

/// Permissionless: return a slash claim nobody collected to the vault. The claim
/// stays valid until this runs, so clients must stop offering it at the expiry time.
pub fn expire_slash_claim(ctx: Context<CleanUpBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Slashed && request.auction_slash_claim > 0,
        WrapSynthError::InvalidStatus
    );
    require!(
        Clock::get()?.unix_timestamp >= request.deadline + SLASH_CLAIM_EXPIRY + SECRET_RACE_GRACE,
        WrapSynthError::DeadlineNotExpired
    );
    let vault = &mut ctx.accounts.vault;
    vault.locked_collateral = vault
        .locked_collateral
        .checked_sub(request.auction_slash_claim)
        .ok_or(WrapSynthError::InsufficientCollateral)?;
    request.auction_slash_claim = 0;
    emit_burn_lifecycle(request, BURN_EVENT_SLASH_CLAIM_EXPIRED);
    Ok(())
}

// ─── abandon_proposed_burn ────────────────────────────────────────────────────

pub fn abandon_proposed_burn(ctx: Context<AbandonProposedBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Proposed,
        WrapSynthError::InvalidStatus
    );

    let clock = Clock::get()?;
    // Permissionless after the requester's exclusive choice window, mirroring
    // third-party abort_burn: without it a Proposed burn with a vanished user
    // AND a vanished LP could never clear active_burn_count, permanently
    // blocking open_auction/resolve_kick/backstop and bricking the vault's
    // liquidation. The reveal requirement on the user's reclaim (see
    // resolve_declined_proposal) already protects an LP that paid XMR, so the
    // caller identity carries no economic consequence.
    require!(
        clock.unix_timestamp >= request.deadline + BURN_CHOICE_WINDOW,
        WrapSynthError::DeadlineNotExpired
    );

    let vault = &mut ctx.accounts.vault;
    // No liquidation-nonce gate: a live Proposed burn's lock can never have
    // been consumed by liquidation (open_auction requires active_burn_count ==
    // 0 and resolve_burn_for_auction requires a nonce match), so skipping the
    // release would strand the collateral permanently.
    let total_lock = request.locked_collateral + request.reward_collateral;
    if vault.locked_collateral < total_lock {
        return err!(WrapSynthError::InsufficientCollateral);
    }
    vault.locked_collateral -= total_lock;
    crate::utils::math::release_burn_lock(vault, total_lock);

    let global = &mut ctx.accounts.global_state.load_mut()?;
    if global.global_pending_burn_debt < request.wsxmr_amount {
        global.global_pending_burn_debt = 0;
    } else {
        global.global_pending_burn_debt -= request.wsxmr_amount;
    }

    vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
    vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
    vault.abandoned_burn_debt = vault
        .abandoned_burn_debt
        .checked_add(request.wsxmr_amount)
        .ok_or(WrapSynthError::MathOverflow)?;

    // Do NOT restore wsXMR — the user must reveal userSecret via
    // resolve_declined_proposal to reclaim it, which also gives the LP the key
    // material to sweep the shared XMR output.
    request.abandoned = true;
    request.status = BurnStatus::Cancelled;
    emit_burn_lifecycle(request, BURN_EVENT_ABANDONED);
    msg!("Burn abandoned by LP: {:?}", request.request_id);
    Ok(())
}


// ─── expire_abandoned_burn ────────────────────────────────────────────────────

/// Permissionless finalizer for an abandoned proposed burn whose user never
/// revealed `user_secret` to reclaim wsXMR. The wsXMR supply was already reduced
/// at request time; after the claim window the corresponding vault debt is now
/// reduced too, bounding the LP griefing cost and preventing permanent
/// unburnable debt. No collateral moves: the burn lock was already released by
/// `abandon_proposed_burn` or auction resolution.
pub fn expire_abandoned_burn(ctx: Context<ExpireAbandonedBurn>) -> Result<()> {
    let request = &mut ctx.accounts.burn_request;
    require!(
        request.status == BurnStatus::Cancelled && request.abandoned,
        WrapSynthError::InvalidStatus
    );
    let now = Clock::get()?.unix_timestamp;
    require!(
        now >= request.deadline + ABANDONED_CLAIM_WINDOW + SECRET_RACE_GRACE,
        WrapSynthError::DeadlineNotExpired
    );

    let vault = &mut ctx.accounts.vault;
    let global = &mut ctx.accounts.global_state.load_mut()?;
    let actual_debt = get_actual_debt(vault.normalized_debt, global.global_debt_index);
    let reducible = actual_debt.saturating_sub(vault.pending_burn_debt);
    let extinguish = request.wsxmr_amount.min(reducible);
    let normalized_burn = normalize_debt(extinguish, global.global_debt_index)
        .min(vault.normalized_debt);
    vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_burn);
    vault.abandoned_burn_debt = vault
        .abandoned_burn_debt
        .saturating_sub(request.wsxmr_amount);
    global.global_total_debt = global
        .global_total_debt
        .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));

    // Mirror repay_debt/redeem_par: extinguishing the last debt must lift the
    // freeze. Every other unfreeze path requires debt > 0, so skipping this would
    // strand the vault's remaining collateral permanently.
    if vault.frozen && vault.normalized_debt == 0 {
        vault.frozen = false;
    }

    // Close the late claim. `resolve_declined_proposal` now fails because the
    // request is neither a live Proposed burn nor an abandoned late claim.
    request.abandoned = false;
    emit_burn_lifecycle(request, BURN_EVENT_ABANDONED_EXPIRED);
    msg!(
        "Abandoned burn expired: {:?}, debt extinguished {}",
        request.request_id,
        request.wsxmr_amount
    );
    Ok(())
}

#[derive(Accounts)]
#[instruction(wsxmr_amount: u64, claim_commitment: [u8; 32], user_public_key: [u8; 32], user_view_key: [u8; 32], request_id: [u8; 32], min_burn_reward_bps: u16)]
pub struct RequestBurn<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = vault.active @ WrapSynthError::VaultNotActive,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    #[account(
        init,
        payer = user,
        space = BurnRequest::LEN,
        seeds = [BURN_REQUEST_SEED, user.key().as_ref(), request_id.as_ref()],
        bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    /// Burner's PendingReturns PDA. It is created/repaired in the same transaction
    /// so no burn can later strand settlement proceeds behind a missing account.
    #[account(
        init_if_needed,
        payer = user,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, user.key().as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = user_wsxmr_ata.owner == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RedeemPar<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = vault.active @ WrapSynthError::VaultNotActive,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    /// Auction PDA — required whenever the vault has an active kick so the
    /// offering can be shrunk 1:1 with every post-open redemption (N2).
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Option<Box<Account<'info, Auction>>>,

    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = user_wsxmr_ata.owner == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        constraint = user_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = user_collateral_ata.owner == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub user_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct ProposeHash<'info> {
    pub lp: Signer<'info>,

    #[account(
        seeds = [VAULT_SEED, lp.key().as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
}

#[derive(Accounts)]
pub struct ConfirmMoneroLock<'info> {
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.user == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
}

#[derive(Accounts)]
pub struct RevealBurnSecret<'info> {
    /// CHECK: permissionless — anyone can reveal the secret on behalf of the LP
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
}

#[derive(Accounts)]
pub struct SettleBurn<'info> {
    /// CHECK: permissionless — anyone can settle after the secret is revealed
    #[account(mut)]
    pub caller: Signer<'info>,

    /// CHECK: LP address for vault seed derivation
    pub vault_lp: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault_lp.key().as_ref()],
        bump = vault.bump,
        constraint = vault.key() == burn_request.lp_vault @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    /// Burn user's PendingReturns. init_if_needed plus in-handler owner/bump
    /// validation keeps legacy in-flight burns settleable and repairs ownerless shells.
    #[account(
        init_if_needed,
        payer = caller,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, burn_request.user.as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FinalizeBurn<'info> {
    /// CHECK: permissionless — anyone holding the secret can finalize
    #[account(mut)]
    pub caller: Signer<'info>,

    /// CHECK: LP address for vault seed derivation
    pub vault_lp: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault_lp.key().as_ref()],
        bump = vault.bump,
        constraint = vault.key() == burn_request.lp_vault @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    /// Burn user's PendingReturns. init_if_needed plus in-handler owner/bump
    /// validation keeps legacy in-flight burns settleable and repairs ownerless shells.
    #[account(
        init_if_needed,
        payer = caller,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, burn_request.user.as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimSlashedCollateral<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    /// CHECK: LP address for vault seed derivation
    pub vault_lp: AccountInfo<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault_lp.key().as_ref()],
        bump = vault.bump,
        constraint = vault.key() == burn_request.lp_vault @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.user == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(
        init_if_needed,
        payer = user,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, user.key().as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AbortBurn<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = user_wsxmr_ata.owner == burn_request.user @ WrapSynthError::Unauthorized,
    )]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ForceSettleBurn<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    /// Burn user's PendingReturns. init_if_needed plus in-handler owner/bump
    /// validation keeps legacy in-flight burns settleable and repairs ownerless shells.
    #[account(
        init_if_needed,
        payer = caller,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, burn_request.user.as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResolveDeclinedProposal<'info> {
    /// CHECK: permissionless — anyone can resolve after the deadline
    #[account(mut)]
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(
        mut,
        constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount,
    )]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount,
        constraint = user_wsxmr_ata.owner == burn_request.user @ WrapSynthError::Unauthorized,
    )]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}


#[derive(Accounts)]
pub struct ExpireAbandonedBurn<'info> {
    /// Permissionless finalizer caller; pays only transaction fees.
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AbandonProposedBurn<'info> {
    /// Permissionless after the requester's choice window; pays only transaction fees.
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SettleDeclinedAtMarket<'info> {
    #[account(mut)]
    pub user: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
        constraint = burn_request.user == user.key() @ WrapSynthError::Unauthorized,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,

    /// Burn user's PendingReturns. init_if_needed plus in-handler owner/bump
    /// validation keeps legacy in-flight burns settleable and repairs ownerless shells.
    #[account(
        init_if_needed,
        payer = user,
        space = PendingReturns::LEN,
        seeds = [PENDING_RETURNS_SEED, burn_request.user.as_ref()],
        bump,
    )]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,

    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,

    #[account(
        mut,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
        constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    #[account(
        mut,
        seeds = [PROGRAM_COLLATERAL_SEED],
        bump,
        constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount,
    )]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,

    pub collateral_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CleanUpBurn<'info> {
    /// Permissionless: pays only transaction fees.
    pub caller: Signer<'info>,

    #[account(
        mut,
        seeds = [VAULT_SEED, vault.lp_address.as_ref()],
        bump = vault.bump,
        constraint = burn_request.lp_vault == vault.key() @ WrapSynthError::Unauthorized,
    )]
    pub vault: Box<Account<'info, Vault>>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(
        mut,
        seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()],
        bump = burn_request.bump,
    )]
    pub burn_request: Box<Account<'info, BurnRequest>>,
}
