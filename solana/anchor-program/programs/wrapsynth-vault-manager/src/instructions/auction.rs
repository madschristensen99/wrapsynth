use anchor_lang::prelude::*;
use anchor_spl::token::{
    self as collateral_token, Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount,
};
use anchor_spl::token_2022::{burn as burn_tokens, Burn as BurnCpi, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::instructions::vault_management::{
    cancel_kick_bond_to_lp, kick_phase, slash_to_pool, transfer_collateral_signed, vault_key_for,
};
use crate::state::{
    ensure_pending_returns, Auction, BurnRequest, BurnStatus, GlobalState, KickPhase,
    PendingReturns, Vault,
};
use crate::utils::market::{coverage_threshold, endogenous_risk, enforce_bootstrap_debt_caps, market_liquidation_coverage_ok};
use crate::utils::math::{get_actual_debt, normalize_debt, par_lamports};

// ─── token helpers ───────────────────────────────────────────────────────────

fn move_bond_collateral<'info>(
    vault_key: &Pubkey,
    auction: &Account<'info, Auction>,
    bond_escrow: &AccountInfo<'info>,
    collateral_mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[AUCTION_SEED, vault_key.as_ref(), &[auction.bump]];
    transfer_collateral_signed(
        token_program,
        bond_escrow,
        collateral_mint,
        to,
        &auction.to_account_info(),
        seeds,
        amount,
        COLLATERAL_TOKEN_DECIMALS,
    )
}

fn transfer_from_vault_collateral<'info>(
    vault: &Vault,
    vault_account: &AccountInfo<'info>,
    vault_collateral_escrow: &AccountInfo<'info>,
    collateral_mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[VAULT_SEED, vault.lp_address.as_ref(), &[vault.bump]];
    transfer_collateral_signed(
        token_program,
        vault_collateral_escrow,
        collateral_mint,
        to,
        vault_account,
        seeds,
        amount,
        COLLATERAL_TOKEN_DECIMALS,
    )
}

/// Record the actual grace→auction transition. The Dutch clock is deliberately
/// anchored here rather than at kick time: keepers may need additional time to
/// unwind co-LP and resolve committed burns, and that operational time must not
/// consume bidder price-discovery time (L3).
fn mark_auction_open(auction: &mut Auction, vault: &mut Vault) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    auction.auction_opened = true;
    auction.open_time = now;
    auction.auction_end = now + AUCTION_OPEN_DELAY_SECONDS + AUCTION_DURATION_SECONDS;
    vault.liquidation_nonce = vault
        .liquidation_nonce
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    vault.mint_nonce = vault
        .mint_nonce
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    auction.offered_collateral = vault
        .collateral_amount
        .saturating_sub(vault.locked_collateral);
    Ok(())
}

// ─── kick ────────────────────────────────────────────────────────────────────

pub fn kick(ctx: Context<Kick>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(
        Clock::get()?.unix_timestamp >= vault.last_kick_resolved + KICK_COOLDOWN_SECONDS,
        WrapSynthError::KickOnCooldown
    );
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    require!(debt > 0, WrapSynthError::InsufficientDebt);
    let risk = endogenous_risk(&mut ctx.accounts.market_pool)?;
    // Coverage must ALWAYS be proven insufficient — never skip the check. When the
    // endogenous oracle is active its liquidation threshold applies; when inactive
    // the static kick bar is 80% of the vault's declared par terms. That spread is
    // essential: mint capacity is at 100% of declared terms, so equality would put
    // every fully-utilized vault exactly on the kick line.
    let liquidation_threshold = if risk.active {
        risk.liquidation_threshold
    } else {
        vault
            .threshold_lamports_per_wsxmr
            .saturating_mul(STATIC_LIQUIDATION_BPS as u128)
            / BPS_DENOMINATOR as u128
    };
    // Burn obligations remain fully counted while their exact collateral reserve
    // is added back in market_liquidation_coverage_ok/kick_backing. A burn is
    // therefore coverage-neutral: a slash pays par from its own lock and a normal
    // settle releases that lock while removing the same debt.
    let obligations = debt;
    require!(
        !market_liquidation_coverage_ok(
            &ctx.accounts.market_pool,
            vault,
            obligations,
            liquidation_threshold,
            risk.active
        ),
        WrapSynthError::VaultHealthyEndogenous
    );
    ensure_pending_returns(
        &mut ctx.accounts.kicker_pending_returns,
        ctx.accounts.kicker.key(),
        ctx.bumps.kicker_pending_returns,
    )?;
    start_kick(
        vault,
        &mut ctx.accounts.auction,
        &ctx.accounts.kicker,
        &ctx.accounts.kicker_collateral_ata,
        &ctx.accounts.bond_escrow,
        &ctx.accounts.collateral_mint,
        &ctx.accounts.collateral_token_program,
        false,
    )
}

pub fn reauction(ctx: Context<Reauction>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(vault.frozen, WrapSynthError::InvalidStatus);
    require!(!vault.reauction_used, WrapSynthError::NoReauctionAvailable);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(
        Clock::get()?.unix_timestamp >= vault.last_kick_resolved + KICK_COOLDOWN_SECONDS,
        WrapSynthError::KickOnCooldown
    );
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    require!(
        get_actual_debt(vault.normalized_debt, global_debt_index) > 0,
        WrapSynthError::InsufficientDebt
    );
    vault.reauction_used = true;
    vault.frozen = false;
    ensure_pending_returns(
        &mut ctx.accounts.kicker_pending_returns,
        ctx.accounts.kicker.key(),
        ctx.bumps.kicker_pending_returns,
    )?;
    start_kick(
        vault,
        &mut ctx.accounts.auction,
        &ctx.accounts.kicker,
        &ctx.accounts.kicker_collateral_ata,
        &ctx.accounts.bond_escrow,
        &ctx.accounts.collateral_mint,
        &ctx.accounts.collateral_token_program,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn start_kick<'info>(
    vault: &mut Vault,
    auction: &mut Box<Account<'info, Auction>>,
    kicker: &Signer<'info>,
    kicker_collateral_ata: &Account<'info, CollateralTokenAccount>,
    bond_escrow: &Account<'info, CollateralTokenAccount>,
    collateral_mint: &Account<'info, CollateralMint>,
    collateral_token_program: &Program<'info, Token>,
    is_reauction: bool,
) -> Result<()> {
    // Sized on TOTAL backing (idle + deployed co-LP): a mostly-deployed vault must
    // not be freezable for a near-zero bond.
    let bond = (((crate::utils::math::total_backing_nominal(vault) as u128)
        .checked_mul(KICK_BOND_BPS as u128)
        .unwrap_or(0))
        / BPS_DENOMINATOR as u128) as u64;
    let bond = bond.max(KICK_BOND_MIN_COLLATERAL);
    require!(bond > 0, WrapSynthError::InsufficientCollateral);

    collateral_token::transfer_checked(
        CpiContext::new(
            collateral_token_program.to_account_info(),
            collateral_token::TransferChecked {
                from: kicker_collateral_ata.to_account_info(),
                mint: collateral_mint.to_account_info(),
                to: bond_escrow.to_account_info(),
                authority: kicker.to_account_info(),
            },
        ),
        bond,
        collateral_mint.decimals,
    )?;

    let now = Clock::get()?.unix_timestamp;
    let vault_key = vault_key_for(vault);
    auction.vault = vault_key;
    auction.kicker = kicker.key();
    auction.bond = bond;
    auction.kick_time = now;
    // Fallback no-bid deadline if keeper work never manages to open the auction.
    // Once open_auction succeeds this timestamp is re-anchored to the actual
    // open time plus the full open-delay/duration (L3).
    auction.auction_end =
        now + KICK_GRACE_SECONDS + AUCTION_OPEN_DELAY_SECONDS + AUCTION_DURATION_SECONDS;
    auction.open_time = 0;
    auction.offered_collateral = 0;
    auction.auction_opened = false;
    auction.active = true;
    auction.is_reauction = is_reauction;
    let (_, bump) = Pubkey::find_program_address(&[AUCTION_SEED, vault_key.as_ref()], &crate::ID);
    auction.bump = bump;
    vault.kick_active = true;
    msg!(
        "Kick started on vault {}: bond {} collateral",
        vault.lp_address,
        bond
    );
    Ok(())
}

// ─── resolve_burn_for_auction ────────────────────────────────────────────────

pub fn resolve_burn_for_auction(ctx: Context<ResolveBurnForAuction>) -> Result<()> {
    let vault_borrow_key = ctx.accounts.vault.key();
    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let auction = &ctx.accounts.auction;
    require!(auction.active, WrapSynthError::NoActiveKick);
    require!(
        auction.vault == vault_key_for(vault),
        WrapSynthError::InvalidValue
    );
    require!(
        kick_phase(auction) != KickPhase::Grace,
        WrapSynthError::BidNotOpen
    );

    let request = &mut ctx.accounts.burn_request;
    require!(
        request.lp_vault == vault_borrow_key,
        WrapSynthError::InvalidBurnRequest
    );
    require!(
        request.vault_liquidation_nonce == vault.liquidation_nonce,
        WrapSynthError::BurnInvalidatedByLiquidation
    );
    ensure_pending_returns(
        &mut ctx.accounts.user_pending_returns,
        request.user,
        ctx.bumps.user_pending_returns,
    )?;
    let total_locked = request.locked_collateral + request.reward_collateral;

    let now = Clock::get()?.unix_timestamp;
    match request.status {
        BurnStatus::Requested => {
            // No LP proposal means the LP server never had a shared address to
            // pay, so the user can be made whole immediately.
            vault.locked_collateral = vault.locked_collateral.saturating_sub(total_locked);
            crate::utils::math::release_burn_lock(vault, total_locked);
            vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
            vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
            let bump = {
                let global = &mut ctx.accounts.global_state.load_mut()?;
                global.global_pending_burn_debt = global
                    .global_pending_burn_debt
                    .saturating_sub(request.wsxmr_amount);
                global.bump
            };
            let seeds: &[&[u8]] = &[GLOBAL_STATE_SEED, &[bump]];
            anchor_spl::token_interface::mint_to(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    anchor_spl::token_interface::MintTo {
                        mint: ctx.accounts.wsxmr_mint.to_account_info(),
                        to: ctx.accounts.user_wsxmr_ata.to_account_info(),
                        authority: ctx.accounts.global_state.to_account_info(),
                    },
                    &[seeds],
                ),
                request.wsxmr_amount,
            )?;
            request.status = BurnStatus::Cancelled;
        }
        BurnStatus::Proposed => {
            // The LP may already have paid XMR into the shared address. Do not
            // restore the user's wsXMR for free: mirror abandon_proposed_burn and
            // require the user secret reveal before the refund can be claimed.
            vault.locked_collateral = vault.locked_collateral.saturating_sub(total_locked);
            crate::utils::math::release_burn_lock(vault, total_locked);
            vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
            vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
            vault.abandoned_burn_debt = vault
                .abandoned_burn_debt
                .checked_add(request.wsxmr_amount)
                .ok_or(WrapSynthError::MathOverflow)?;
            let global = &mut ctx.accounts.global_state.load_mut()?;
            global.global_pending_burn_debt = global
                .global_pending_burn_debt
                .saturating_sub(request.wsxmr_amount);
            request.abandoned = true;
            request.deadline = now;
            request.status = BurnStatus::Cancelled;
        }
        BurnStatus::Committed => {
            let lp_revealed = request.revealed_secret != [0u8; 32];
            // A committed burn keeps its own reveal deadline even when the
            // vault's grace period ends first. Force-slashing it early can make
            // an honest LP pay par after it already sent the XMR, and a reveal
            // racing the slash would publish the LP secret in a reverting
            // transaction. Once the LP has revealed, settlement is safe at any
            // time because the user can already spend the shared output.
            if !lp_revealed {
                require!(
                    now >= request.deadline + BURN_FINALIZE_GRACE + SECRET_RACE_GRACE,
                    WrapSynthError::DeadlineNotExpired
                );
            }
            let payout = if lp_revealed {
                request.reward_collateral.min(vault.collateral_amount)
            } else {
                let par_collateral =
                    par_lamports(request.wsxmr_amount, request.threshold_at_request);
                par_collateral
                    .min(request.locked_collateral)
                    .min(vault.collateral_amount)
            };

            crate::utils::math::release_burn_lock(vault, total_locked);
            if lp_revealed {
                // The user can already spend the shared XMR from the public LP
                // secret, so settle the reward immediately like a normal burn.
                vault.locked_collateral = vault.locked_collateral.saturating_sub(total_locked);
                vault.collateral_amount = vault.collateral_amount.saturating_sub(payout);
            } else {
                // Keep exactly the par claim locked inside the vault and release
                // the excess/reward. The claim is paid only when the user reveals
                // user_secret through claim_slashed_collateral, giving the LP the
                // key half needed to sweep its XMR back.
                vault.locked_collateral = vault
                    .locked_collateral
                    .saturating_sub(total_locked)
                    .saturating_add(payout);
                request.auction_slash_claim = payout;
            }

            let global = &mut ctx.accounts.global_state.load_mut()?;
            let normalized_burn = normalize_debt(request.wsxmr_amount, global.global_debt_index)
                .min(vault.normalized_debt);
            vault.normalized_debt -= normalized_burn;
            global.global_total_debt = global
                .global_total_debt
                .saturating_sub(get_actual_debt(normalized_burn, global.global_debt_index));
            global.global_pending_burn_debt = global
                .global_pending_burn_debt
                .saturating_sub(request.wsxmr_amount);
            if lp_revealed && payout > 0 {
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
            }
            vault.active_burn_count = vault.active_burn_count.saturating_sub(1);
            vault.pending_burn_debt = vault.pending_burn_debt.saturating_sub(request.wsxmr_amount);
            request.status = if lp_revealed {
                BurnStatus::Completed
            } else {
                BurnStatus::Slashed
            };
        }
        _ => return err!(WrapSynthError::InvalidStatus),
    }
    Ok(())
}

// ─── open_auction / bid / resolve ────────────────────────────────────────────

pub fn open_auction(ctx: Context<OpenAuction>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    let auction = &mut ctx.accounts.auction;
    require!(auction.active, WrapSynthError::NoActiveKick);
    require!(
        auction.vault == vault_key_for(vault),
        WrapSynthError::InvalidValue
    );
    let phase = kick_phase(auction);
    require!(phase != KickPhase::Grace, WrapSynthError::BidNotOpen);
    require!(phase != KickPhase::Ended, WrapSynthError::InvalidStatus);
    if !auction.auction_opened {
        require!(
            vault.active_burn_count == 0,
            WrapSynthError::UnresolvedBurns
        );
        require!(
            vault.deployed_collateral == 0,
            WrapSynthError::UnresolvedBurns
        );
        mark_auction_open(auction, vault)?;
        msg!(
            "Auction opened on vault {}: {} collateral offered",
            vault.lp_address,
            auction.offered_collateral
        );
    }
    Ok(())
}

pub fn bid(ctx: Context<Bid>, wsxmr_amount: u64) -> Result<()> {
    let vault_account_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    let auction = &mut ctx.accounts.auction;
    require!(auction.active, WrapSynthError::NoActiveKick);
    require!(
        auction.vault == vault_key_for(vault),
        WrapSynthError::InvalidValue
    );
    require!(
        kick_phase(auction) == KickPhase::Active,
        WrapSynthError::BidNotOpen
    );
    require!(auction.auction_opened, WrapSynthError::BidNotOpen);

    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let total_debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    let debt = total_debt.saturating_sub(vault.abandoned_burn_debt);
    if debt == 0 {
        // Debt hit zero before a bid concluded the auction — e.g. holders
        // redeemed the vault down at par, or only abandoned burn liability
        // remains. That is a cure outcome, so the kicker is refunded through
        // PendingReturns exactly like a grace cure (M5).
        let refunded = cancel_kick_bond_to_lp(
            vault,
            auction,
            Some(&ctx.accounts.bond_escrow.to_account_info()),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            Some(&mut ctx.accounts.kicker_pending_returns),
            Some(&ctx.accounts.program_collateral_pool.to_account_info()),
        )?;
        if refunded > 0 {
            let global = &mut ctx.accounts.global_state.load_mut()?;
            global.global_pending_collateral = global
                .global_pending_collateral
                .checked_add(refunded)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
        return Ok(());
    }

    require!(wsxmr_amount > 0, WrapSynthError::ZeroAmount);
    require!(wsxmr_amount <= debt, WrapSynthError::BurnExceedsVaultDebt);
    let tranche = wsxmr_amount;

    // Tranche pricing: every unit of total vault debt (including abandoned burn
    // liability) carries offered_collateral/total_debt of the auction offering,
    // so clearing `tranche` units costs exactly that pro-rata share. The
    // (1 - X(t)) discount stays in the vault and accrues to the remaining
    // debt; successive tranches keep a constant collateral-per-debt ratio.
    let tranche_offered = (((auction.offered_collateral as u128)
        .checked_mul(tranche as u128)
        .unwrap_or(0))
        / (total_debt as u128).max(1))
        .min(u64::MAX as u128) as u64;
    require!(tranche_offered > 0, WrapSynthError::InsufficientCollateral);
    auction.offered_collateral = auction.offered_collateral.saturating_sub(tranche_offered);

    let x_bps = current_x_bps(auction);
    let bidder_payout = (((tranche_offered as u128)
        .checked_mul(x_bps as u128)
        .unwrap_or(0))
        / BPS_DENOMINATOR as u128)
        .min(u64::MAX as u128) as u64;
    let surplus = tranche_offered.saturating_sub(bidder_payout);
    let chip = (((surplus as u128).checked_mul(CHIP_BPS as u128).unwrap_or(0))
        / BPS_DENOMINATOR as u128) as u64;
    let total_out = bidder_payout.saturating_add(chip);
    vault.collateral_amount = vault
        .collateral_amount
        .checked_sub(total_out)
        .ok_or(WrapSynthError::InsufficientCollateral)?;

    let normalized_cleared = normalize_debt(tranche, global_debt_index).min(vault.normalized_debt);
    vault.normalized_debt = vault.normalized_debt.saturating_sub(normalized_cleared);
    let remaining = get_actual_debt(vault.normalized_debt, global_debt_index)
        .saturating_sub(vault.abandoned_burn_debt);
    let final_clear = remaining == 0;

    // Kick is objectively coverage-gated. A bid therefore resolves a kick that
    // already proved undercoverage at kick time, regardless of how small the
    // clearing collateral fraction is: at beta's high static par floor, correct
    // liquidations are expected to clear far below the old fixed 80% "sane"
    // bound. The bond is refunded only when this tranche clears the last of the
    // circulating debt; partial tranches pay their chip immediately and leave
    // the auction (and bond) open for the remainder.
    let mut kicker_credit = chip;
    if final_clear {
        kicker_credit = kicker_credit
            .checked_add(auction.bond)
            .ok_or(WrapSynthError::MathOverflow)?;
        if auction.bond > 0 {
            move_bond_collateral(
                &auction.vault,
                auction,
                &ctx.accounts.bond_escrow.to_account_info(),
                &ctx.accounts.collateral_mint.to_account_info(),
                &ctx.accounts.program_collateral_pool.to_account_info(),
                &ctx.accounts.collateral_token_program,
                auction.bond,
            )?;
        }
    }

    if chip > 0 {
        transfer_from_vault_collateral(
            vault,
            &vault_account_info,
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.program_collateral_pool.to_account_info(),
            &ctx.accounts.collateral_token_program,
            chip,
        )?;
    }
    if kicker_credit > 0 {
        ctx.accounts.kicker_pending_returns.collateral_amount = ctx
            .accounts
            .kicker_pending_returns
            .collateral_amount
            .checked_add(kicker_credit)
            .ok_or(WrapSynthError::MathOverflow)?;
    }
    transfer_from_vault_collateral(
        vault,
        &vault_account_info,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.bidder_collateral_ata.to_account_info(),
        &ctx.accounts.collateral_token_program,
        bidder_payout,
    )?;

    {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        if kicker_credit > 0 {
            global.global_pending_collateral = global
                .global_pending_collateral
                .checked_add(kicker_credit)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
        global.global_total_debt = global
            .global_total_debt
            .saturating_sub(get_actual_debt(normalized_cleared, global_debt_index));
        // L3: preserve an objective on-chain signal when the liquidation's
        // backing was insufficient for the fixed-par collateral obligation.
        // The Dutch clearing discount itself is NOT bad debt: unpurchased
        // surplus remains in vault collateral. This cumulative audit
        // signal is not a repayable obligation.
        let par_obligation = par_lamports(tranche, vault.threshold_lamports_per_wsxmr);
        global.global_bad_debt = global
            .global_bad_debt
            .saturating_add(par_obligation.saturating_sub(tranche_offered));
    }
    if final_clear {
        vault.last_kick_resolved = Clock::get()?.unix_timestamp;
        vault.kick_active = false;
        auction.active = false;
        auction.bond = 0;
        auction.offered_collateral = 0;
    }

    burn_tokens(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            BurnCpi {
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
                from: ctx.accounts.bidder_wsxmr_ata.to_account_info(),
                authority: ctx.accounts.bidder.to_account_info(),
            },
        ),
        tranche,
    )?;
    msg!(
        "Auction tranche settled: debt {}, X {}bps, payout {}, final {}",
        tranche,
        x_bps,
        bidder_payout,
        final_clear
    );
    Ok(())
}

pub fn resolve_kick(ctx: Context<ResolveKick>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    let auction = &mut ctx.accounts.auction;
    require!(auction.active, WrapSynthError::NoActiveKick);
    require!(
        auction.vault == vault_key_for(vault),
        WrapSynthError::InvalidValue
    );
    require!(
        kick_phase(auction) == KickPhase::Ended,
        WrapSynthError::AuctionNotEnded
    );

    if !auction.auction_opened {
        require!(
            vault.active_burn_count == 0 && vault.deployed_collateral == 0,
            WrapSynthError::UnresolvedBurns
        );
        mark_auction_open(auction, vault)?;
    }
    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let circulating_debt = get_actual_debt(vault.normalized_debt, global_debt_index)
        .saturating_sub(vault.abandoned_burn_debt);
    if circulating_debt == 0 {
        // Zero-debt resolution is a cure outcome: refund the kicker through
        // PendingReturns rather than forfeiting the bond to the vault (M5).
        let refunded = cancel_kick_bond_to_lp(
            vault,
            auction,
            Some(&ctx.accounts.bond_escrow.to_account_info()),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_token_program,
            Some(&mut ctx.accounts.kicker_pending_returns),
            Some(&ctx.accounts.program_collateral_pool.to_account_info()),
        )?;
        if refunded > 0 {
            let global = &mut ctx.accounts.global_state.load_mut()?;
            global.global_pending_collateral = global
                .global_pending_collateral
                .checked_add(refunded)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
        return Ok(());
    }

    {
        // L3: an inconclusive auction crystallizes the currently observable
        // par-collateral shortfall even though the debt itself remains frozen.
        // Reauction/backstop may later resolve it economically; this cumulative
        // signal is deliberately never decreased.
        let debt = get_actual_debt(vault.normalized_debt, global_debt_index);
        let par_obligation = par_lamports(debt, vault.threshold_lamports_per_wsxmr);
        let shortfall = par_obligation.saturating_sub(auction.offered_collateral);
        if shortfall > 0 {
            let global = &mut ctx.accounts.global_state.load_mut()?;
            global.global_bad_debt = global.global_bad_debt.saturating_add(shortfall);
        }
    }
    vault.frozen = true;
    vault.last_kick_resolved = Clock::get()?.unix_timestamp;
    vault.kick_active = false;
    // Inconclusive auction: the bond is forfeited to the VAULT, never refunded to
    // the kicker. A freeze must always cost the attacker; honest correct kicks are
    // expected to conclude with a bid (which pays the bond out per wrongful rules).
    cancel_kick_bond_to_lp(
        vault,
        auction,
        Some(&ctx.accounts.bond_escrow.to_account_info()),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_token_program,
        None,
        None,
    )?;
    auction.active = false;
    auction.bond = 0;
    auction.offered_collateral = 0;
    msg!(
        "Vault {} frozen after inconclusive auction",
        vault.lp_address
    );
    Ok(())
}

// ─── backstop ────────────────────────────────────────────────────────────────

pub fn backstop_vault(ctx: Context<BackstopVault>) -> Result<()> {
    let old_vault_account_info = ctx.accounts.old_vault.to_account_info();
    let old = &mut ctx.accounts.old_vault;
    let new = &mut ctx.accounts.new_vault;
    require!(old.active && new.active, WrapSynthError::VaultNotActive);
    require!(old.key() != new.key(), WrapSynthError::InvalidValue);
    require!(!new.frozen, WrapSynthError::VaultFrozen);
    require!(!new.kick_active, WrapSynthError::KickActive);

    // A vault that is already frozen has already had its inconclusive-auction
    // shortfall recorded by resolve_kick. Only direct backstop of an ended but
    // not-yet-resolved auction performs the freeze inline here, so only that
    // path may record the shortfall below — otherwise the same debt would be
    // double-counted in the cumulative bad-debt signal.
    let froze_inline = old.kick_active;
    if old.kick_active {
        require!(ctx.accounts.auction.is_some(), WrapSynthError::InvalidValue);
        let auction = ctx.accounts.auction.as_mut().unwrap();
        require!(auction.active, WrapSynthError::NoActiveKick);
        require!(
            auction.vault == vault_key_for(old),
            WrapSynthError::InvalidValue
        );
        require!(
            kick_phase(auction) == KickPhase::Ended,
            WrapSynthError::KickActive
        );
        resolve_kick_to_frozen_inline(
            old,
            auction,
            ctx.accounts.bond_escrow.as_ref(),
            Some(&ctx.accounts.old_vault_collateral_escrow),
            &ctx.accounts.collateral_mint,
            &ctx.accounts.collateral_token_program,
        )?;
    }
    require!(old.frozen, WrapSynthError::InvalidStatus);
    require!(
        old.active_burn_count == 0 && old.deployed_collateral == 0,
        WrapSynthError::UnresolvedBurns
    );

    let (global_debt_index, global_total_debt) = {
        let global = ctx.accounts.global_state.load()?;
        (global.global_debt_index, global.global_total_debt)
    };
    let old_total_debt = get_actual_debt(old.normalized_debt, global_debt_index);
    let old_debt = old_total_debt.saturating_sub(old.abandoned_burn_debt);
    require!(old_debt > 0, WrapSynthError::InsufficientDebt);
    let free_old = old.collateral_amount.saturating_sub(old.locked_collateral);
    let absorbed = if old_debt < old_total_debt {
        (((free_old as u128).saturating_mul(old_debt as u128)) / (old_total_debt as u128))
            .min(u64::MAX as u128) as u64
    } else {
        free_old
    };
    let normalized_absorb = if old_debt < old_total_debt {
        normalize_debt(old_debt, global_debt_index).min(old.normalized_debt)
    } else {
        old.normalized_debt
    };
    let new_vault_debt_before = get_actual_debt(new.normalized_debt, global_debt_index)
        .checked_add(new.pending_debt)
        .ok_or(WrapSynthError::MathOverflow)?;

    // L4: absorption must not become a stealth way to exceed the capped-beta
    // per-vault exposure limit. Global exposure is unchanged by the transfer, so
    // subtract the old vault's pre-existing debt before adding it to the absorber.
    let risk = endogenous_risk(&mut ctx.accounts.market_pool)?;
    enforce_bootstrap_debt_caps(
        &risk,
        &ctx.accounts.market_pool,
        global_total_debt.saturating_sub(old_debt),
        new_vault_debt_before,
        old_debt,
    )?;

    // L3: the shortfall socialized into the absorbing vault is observable even
    // though the old vault account is rehabilitated with zero circulating debt.
    let old_shortfall = par_lamports(old_debt, old.threshold_lamports_per_wsxmr)
        .saturating_sub(absorbed);
    if froze_inline && old_shortfall > 0 {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        global.global_bad_debt = global.global_bad_debt.saturating_add(old_shortfall);
    }

    new.normalized_debt = new
        .normalized_debt
        .checked_add(normalized_absorb)
        .ok_or(WrapSynthError::MathOverflow)?;
    new.collateral_amount = new
        .collateral_amount
        .checked_add(absorbed)
        .ok_or(WrapSynthError::MathOverflow)?;
    if absorbed > 0 {
        // The old vault data PDA is the token authority.
        let seeds: &[&[u8]] = &[VAULT_SEED, old.lp_address.as_ref(), &[old.bump]];
        transfer_collateral_signed(
            &ctx.accounts.collateral_token_program,
            &ctx.accounts.old_vault_collateral_escrow.to_account_info(),
            &ctx.accounts.collateral_mint.to_account_info(),
            &ctx.accounts.new_vault_collateral_escrow.to_account_info(),
            &old_vault_account_info,
            seeds,
            absorbed,
            COLLATERAL_TOKEN_DECIMALS,
        )?;
    }

    old.normalized_debt = old.normalized_debt.saturating_sub(normalized_absorb);
    old.collateral_amount = old.collateral_amount.saturating_sub(absorbed);
    old.deployed_collateral = 0;
    old.liquidation_nonce = old
        .liquidation_nonce
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    old.mint_nonce = old
        .mint_nonce
        .checked_add(1)
        .ok_or(WrapSynthError::MathOverflow)?;
    old.frozen = false;

    let new_debt = get_actual_debt(new.normalized_debt, global_debt_index);
    let free_new = new.collateral_amount.saturating_sub(new.locked_collateral);
    // L4: the absorber must satisfy the same coverage terms as new risk. In
    // oracle-active mode that can be stricter than its declared static floor.
    let coverage = coverage_threshold(&mut ctx.accounts.market_pool, new)?;
    let required = par_lamports(
        new_debt.saturating_add(new.pending_debt),
        coverage,
    );
    require!(free_new >= required, WrapSynthError::InsufficientCollateral);
    msg!(
        "Vault backstopped: {} → {}, {} debt",
        old.lp_address,
        new.lp_address,
        old_debt
    );
    Ok(())
}

fn resolve_kick_to_frozen_inline<'info>(
    old: &mut Vault,
    auction: &mut Box<Account<'info, Auction>>,
    bond_escrow: Option<&Box<Account<'info, CollateralTokenAccount>>>,
    vault_collateral_escrow: Option<&Box<Account<'info, CollateralTokenAccount>>>,
    collateral_mint: &Account<'info, CollateralMint>,
    collateral_token_program: &Program<'info, Token>,
) -> Result<()> {
    if !auction.auction_opened {
        require!(
            old.active_burn_count == 0 && old.deployed_collateral == 0,
            WrapSynthError::UnresolvedBurns
        );
        mark_auction_open(auction, old)?;
    }
    old.frozen = true;
    old.last_kick_resolved = Clock::get()?.unix_timestamp;
    old.kick_active = false;
    if auction.bond > 0 {
        // R8c consistency with resolve_kick: the bond is forfeited to the frozen
        // vault's equity (here absorbed by the backstopping vault), never refunded
        // to the kicker — a freeze must always cost the attacker.
        require!(
            bond_escrow.is_some() && vault_collateral_escrow.is_some(),
            WrapSynthError::InvalidValue
        );
        let bond = auction.bond;
        move_bond_collateral(
            &auction.vault,
            auction,
            &bond_escrow.unwrap().to_account_info(),
            &collateral_mint.to_account_info(),
            &vault_collateral_escrow.unwrap().to_account_info(),
            collateral_token_program,
            bond,
        )?;
        old.collateral_amount = old
            .collateral_amount
            .checked_add(bond)
            .ok_or(WrapSynthError::MathOverflow)?;
    }
    auction.active = false;
    auction.bond = 0;
    auction.offered_collateral = 0;
    Ok(())
}

pub(crate) fn current_x_bps_at(auction: &Auction, now: i64) -> u64 {
    if !auction.auction_opened || auction.open_time == 0 {
        return HAIRCUT_FLOOR_BPS;
    }
    let start = auction.open_time + AUCTION_OPEN_DELAY_SECONDS;
    if now <= start {
        return HAIRCUT_FLOOR_BPS;
    }
    let elapsed = now - start;
    if elapsed >= AUCTION_DURATION_SECONDS {
        return HAIRCUT_START_BPS;
    }
    let span = HAIRCUT_START_BPS - HAIRCUT_FLOOR_BPS;
    HAIRCUT_FLOOR_BPS + ((span as u128 * elapsed as u128) / AUCTION_DURATION_SECONDS as u128) as u64
}

fn current_x_bps(auction: &Auction) -> u64 {
    let now = Clock::get().map(|c| c.unix_timestamp).unwrap_or(0);
    current_x_bps_at(auction, now)
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct Kick<'info> {
    #[account(mut)]
    pub kicker: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init_if_needed, payer = kicker, space = Auction::LEN, seeds = [AUCTION_SEED, vault.key().as_ref()], bump)]
    pub auction: Box<Account<'info, Auction>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = kicker_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = kicker_collateral_ata.owner == kicker.key() @ WrapSynthError::Unauthorized)]
    pub kicker_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(init_if_needed, payer = kicker, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump, token::mint = collateral_mint, token::authority = auction, token::token_program = collateral_token_program)]
    pub bond_escrow: Box<Account<'info, CollateralTokenAccount>>,
    /// Kicker's PendingReturns PDA, created at kick time so the grace-cure bond
    /// refund (M5) is always payable — it can never be missing or closed.
    #[account(init_if_needed, payer = kicker, space = PendingReturns::LEN, seeds = [PENDING_RETURNS_SEED, kicker.key().as_ref()], bump)]
    pub kicker_pending_returns: Box<Account<'info, PendingReturns>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,
    pub collateral_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Reauction<'info> {
    #[account(mut)]
    pub kicker: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(init_if_needed, payer = kicker, space = Auction::LEN, seeds = [AUCTION_SEED, vault.key().as_ref()], bump)]
    pub auction: Box<Account<'info, Auction>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = kicker_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = kicker_collateral_ata.owner == kicker.key() @ WrapSynthError::Unauthorized)]
    pub kicker_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(init_if_needed, payer = kicker, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump, token::mint = collateral_mint, token::authority = auction, token::token_program = collateral_token_program)]
    pub bond_escrow: Box<Account<'info, CollateralTokenAccount>>,
    /// Kicker's PendingReturns PDA, created at kick time so the grace-cure bond
    /// refund (M5) is always payable — it can never be missing or closed.
    #[account(init_if_needed, payer = kicker, space = PendingReturns::LEN, seeds = [PENDING_RETURNS_SEED, kicker.key().as_ref()], bump)]
    pub kicker_pending_returns: Box<Account<'info, PendingReturns>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    pub collateral_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ResolveBurnForAuction<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Box<Account<'info, Auction>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [BURN_REQUEST_SEED, burn_request.user.as_ref(), burn_request.request_id.as_ref()], bump = burn_request.bump)]
    pub burn_request: Box<Account<'info, BurnRequest>>,
    #[account(init_if_needed, payer = caller, space = PendingReturns::LEN, seeds = [PENDING_RETURNS_SEED, burn_request.user.as_ref()], bump)]
    pub user_pending_returns: Box<Account<'info, PendingReturns>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, constraint = user_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount, constraint = user_wsxmr_ata.owner == burn_request.user @ WrapSynthError::Unauthorized)]
    pub user_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [PROGRAM_COLLATERAL_SEED], bump, constraint = collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenAuction<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Box<Account<'info, Auction>>,
}

#[derive(Accounts)]
pub struct Bid<'info> {
    #[account(mut)]
    pub bidder: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Box<Account<'info, Auction>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = bidder_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = bidder_collateral_ata.owner == bidder.key() @ WrapSynthError::Unauthorized)]
    pub bidder_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    /// Kicker's PendingReturns PDA — created at kick time, so always present.
    /// Receives the bond refund (and chip on bid settlement) so a closed kicker
    /// WSOL ATA can never block liquidation or zero-debt resolution (M5).
    #[account(mut, seeds = [PENDING_RETURNS_SEED, auction.kicker.as_ref()], bump = kicker_pending_returns.bump)]
    pub kicker_pending_returns: Box<Account<'info, PendingReturns>>,
    #[account(mut, seeds = [PROGRAM_COLLATERAL_SEED], bump, constraint = program_collateral_pool.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub program_collateral_pool: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump, constraint = bond_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = bond_escrow.owner == auction.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub bond_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, constraint = bidder_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount, constraint = bidder_wsxmr_ata.owner == bidder.key() @ WrapSynthError::Unauthorized)]
    pub bidder_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct ResolveKick<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, vault.lp_address.as_ref()], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Box<Account<'info, Auction>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump, constraint = bond_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = bond_escrow.owner == auction.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub bond_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    /// Kicker's PendingReturns PDA — created at kick time, so always present.
    /// Receives the bond refund when the kick cancels because debt hit zero
    /// before the auction concluded (M5). The freeze path still forfeits.
    #[account(mut, seeds = [PENDING_RETURNS_SEED, auction.kicker.as_ref()], bump = kicker_pending_returns.bump)]
    pub kicker_pending_returns: Box<Account<'info, PendingReturns>>,
    #[account(mut, seeds = [PROGRAM_COLLATERAL_SEED], bump, constraint = program_collateral_pool.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub program_collateral_pool: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    pub collateral_token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct BackstopVault<'info> {
    #[account(mut)]
    pub new_lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, old_vault.lp_address.as_ref()], bump = old_vault.bump)]
    pub old_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [VAULT_SEED, new_lp.key().as_ref()], bump = new_vault.bump, constraint = new_vault.lp_address == new_lp.key() @ WrapSynthError::Unauthorized)]
    pub new_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [AUCTION_SEED, old_vault.key().as_ref()], bump = auction.bump)]
    pub auction: Option<Box<Account<'info, Auction>>>,
    #[account(mut, seeds = [AUCTION_BOND_SEED, old_vault.key().as_ref()], bump)]
    pub bond_escrow: Option<Box<Account<'info, CollateralTokenAccount>>>,
    #[account(mut)]
    pub kicker_collateral_ata: Option<Box<Account<'info, CollateralTokenAccount>>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, old_vault.key().as_ref()], bump, constraint = old_vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = old_vault_collateral_escrow.owner == old_vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub old_vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, new_vault.key().as_ref()], bump, constraint = new_vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = new_vault_collateral_escrow.owner == new_vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub new_vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub token_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}
