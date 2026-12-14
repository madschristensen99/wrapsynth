use anchor_lang::prelude::*;
use anchor_spl::token::{
    self as collateral_token, Mint as CollateralMint, Token, TokenAccount as CollateralTokenAccount,
};
use anchor_spl::token_2022::{burn as burn_tokens, Burn as BurnCpi, Token2022};
use anchor_spl::token_interface::{Mint, TokenAccount};

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::{Auction, GlobalState, KickPhase, PendingReturns, Vault, VaultAllowlistEntry};
use crate::utils::market::{coverage_threshold, coverage_threshold_with_risk};
use crate::utils::math::{
    deployed_collateral_backing, free_collateral, get_actual_debt, required_collateral,
    kick_backing,
};

// ─── create_vault ────────────────────────────────────────────────────────────

pub fn create_vault(ctx: Context<CreateVault>) -> Result<()> {
    let allowlist_enabled = {
        let global = ctx.accounts.global_state.load()?;
        require!(
            ctx.accounts.collateral_mint.key() == global.collateral_mint,
            WrapSynthError::InvalidCollateralAccount
        );
        global.vault_allowlist_enabled != 0
    };
    if allowlist_enabled {
        let entry = ctx
            .accounts
            .vault_allowlist_entry
            .as_ref()
            .ok_or(WrapSynthError::VaultNotAllowlisted)?;
        let (expected_entry, expected_bump) = Pubkey::find_program_address(
            &[VAULT_ALLOWLIST_SEED, ctx.accounts.lp.key().as_ref()],
            &crate::ID,
        );
        require!(
            entry.key() == expected_entry
                && entry.lp == ctx.accounts.lp.key()
                && entry.bump == expected_bump
                && entry.allowed,
            WrapSynthError::VaultNotAllowlisted
        );
    }
    let vault = &mut ctx.accounts.vault;
    {
        let global = &mut ctx.accounts.global_state.load_mut()?;
        global.vault_count = global
            .vault_count
            .checked_add(1)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    vault.lp_address = ctx.accounts.lp.key();
    vault.collateral_amount = 0;
    vault.locked_collateral = 0;
    vault.burn_locked_collateral = 0;
    vault.normalized_debt = 0;
    vault.pending_debt = 0;
    vault.pending_burn_debt = 0;
    vault.abandoned_burn_debt = 0;
    vault.threshold_lamports_per_wsxmr = MIN_THRESHOLD_COLLATERAL;
    vault.max_mint_wsxmr = 0;
    vault.mint_griefing_deposit = 0;
    vault.mint_fee_bps = 0;
    vault.burn_reward_bps = 0;
    vault.liquidation_nonce = 0;
    vault.mint_nonce = 0;
    vault.min_burn_amount = 0;
    vault.active_burn_count = 0;
    vault.pending_mint_count = 0;
    vault.mint_timeout_seconds = DEFAULT_MINT_TIMEOUT_SECONDS;
    vault.burn_timeout_seconds = DEFAULT_BURN_TIMEOUT_SECONDS;
    vault.whitelisted_minters = [Pubkey::default(); MAX_WHITELISTED_MINTERS];
    vault.whitelisted_minter_count = 0;
    vault.deployed_collateral = 0;
    vault.deployed_wsxmr = 0;
    vault.co_lp_shares = 0;
    vault.max_co_lp_range_bps = DEFAULT_CO_LP_RANGE_BPS;
    vault.kick_active = false;
    vault.frozen = false;
    vault.reauction_used = false;
    vault.last_kick_resolved = 0;
    vault.last_forced_exit_at = 0;
    vault.active = true;
    vault.bump = ctx.bumps.vault;

    msg!("Vault created for LP: {}", ctx.accounts.lp.key());
    Ok(())
}

// ─── SPL collateral transfer helpers ─────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
pub fn transfer_collateral_signed<'info>(
    token_program: &Program<'info, Token>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    signer_seeds: &[&[u8]],
    amount: u64,
    decimals: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    collateral_token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            collateral_token::TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: authority.clone(),
            },
            &[signer_seeds],
        ),
        amount,
        decimals,
    )
}

/// Move slashed collateral from a vault escrow token account into the program
/// pending-returns pool. The per-vault PDA signs; no global collateral authority exists.
// The helper above cannot use the escrow as authority. Rust type erasure makes a
// separate authority parameter easy to omit accidentally, so the actual helper is
// this explicit version used by all production paths.
#[allow(clippy::too_many_arguments)]
pub fn slash_to_pool<'info>(
    vault: &Vault,
    vault_account: &AccountInfo<'info>,
    vault_collateral_escrow: &AccountInfo<'info>,
    collateral_mint: &AccountInfo<'info>,
    collateral_escrow: &AccountInfo<'info>,
    collateral_token_program: &Program<'info, Token>,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds: &[&[u8]] = &[VAULT_SEED, vault.lp_address.as_ref(), &[vault.bump]];
    transfer_collateral_signed(
        collateral_token_program,
        vault_collateral_escrow,
        collateral_mint,
        collateral_escrow,
        vault_account,
        seeds,
        amount,
        decimals,
    )
}

// ─── deposit_collateral ──────────────────────────────────────────────────────
/// SPL collateral deposit. If the vault is in kick GRACE, acting proves liveness:
/// the kick is cancelled and the bond is paid into vault equity.
pub fn deposit_collateral(ctx: Context<DepositCollateral>, amount: u64) -> Result<()> {
    require!(amount > 0, WrapSynthError::ZeroAmount);
    require!(
        ctx.accounts.collateral_mint.key() == ctx.accounts.global_state.load()?.collateral_mint,
        WrapSynthError::InvalidCollateralAccount
    );
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);

    collateral_token::transfer_checked(
        CpiContext::new(
            ctx.accounts.collateral_token_program.to_account_info(),
            collateral_token::TransferChecked {
                from: ctx.accounts.lp_collateral_ata.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault_collateral_escrow.to_account_info(),
                authority: ctx.accounts.lp.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;

    vault.collateral_amount = vault
        .collateral_amount
        .checked_add(amount)
        .ok_or(WrapSynthError::MathOverflow)?;

    // A deposit cancels GRACE only when the post-deposit vault is covered at
    // the effective market/static threshold. Under-covered deposits still
    // credit collateral but do not stop the bonded challenge.
    if vault.kick_active {
        if let Some(auction) = ctx.accounts.auction.as_mut() {
            if auction.active && kick_phase(auction) == KickPhase::Grace {
                let (threshold, risk) = coverage_threshold_with_risk(&mut ctx.accounts.market_pool, vault)?;
                // Cures are stricter than kicks: burn debt remains fully in
                // obligations while its exact reserve is added back to backing,
                // and the LP must restore coverage at the mint/coverage threshold.
                let obligations = get_actual_debt(
                    vault.normalized_debt,
                    ctx.accounts.global_state.load()?.global_debt_index,
                );
                if kick_backing(&ctx.accounts.market_pool, vault, risk.active)
                    >= required_collateral(obligations, threshold)
                {
                    // M5: the refund accounts are mandatory — the LP cannot cure
                    // while starving the kicker's bond refund.
                    require!(
                        ctx.accounts.kicker_pending_returns.is_some()
                            && ctx.accounts.program_collateral_pool.is_some(),
                        WrapSynthError::InvalidValue
                    );
                    let refunded = cancel_kick_bond_to_lp(
                        vault,
                        auction,
                        ctx.accounts.bond_escrow.as_ref(),
                        &ctx.accounts.collateral_mint.to_account_info(),
                        &ctx.accounts.vault_collateral_escrow.to_account_info(),
                        &ctx.accounts.collateral_token_program,
                        ctx.accounts
                            .kicker_pending_returns
                            .as_mut()
                            .map(|b| &mut **b),
                        ctx.accounts
                            .program_collateral_pool
                            .as_ref()
                            .map(|b| b.as_ref()),
                    )?;
                    if refunded > 0 {
                        let global = &mut ctx.accounts.global_state.load_mut()?;
                        global.global_pending_collateral = global
                            .global_pending_collateral
                            .checked_add(refunded)
                            .ok_or(WrapSynthError::MathOverflow)?;
                    }
                }
            }
        }
    }
    msg!(
        "Deposited {} collateral into vault {}",
        amount,
        vault.lp_address
    );
    Ok(())
}

/// Phase-agnostic kick cancellation; callers enforce phase rules. The auction
/// PDA is the bond token account authority and signs the transfer.
pub fn cancel_kick_bond_to_lp<'info>(
    vault: &mut Vault,
    auction: &mut Box<Account<'info, Auction>>,
    bond_escrow: Option<&AccountInfo<'info>>,
    collateral_mint: &AccountInfo<'info>,
    vault_collateral_escrow: &AccountInfo<'info>,
    collateral_token_program: &Program<'info, Token>,
    kicker_pending_returns: Option<&mut Account<'info, PendingReturns>>,
    program_collateral_pool: Option<&AccountInfo<'info>>,
) -> Result<u64> {
    let bond_escrow = bond_escrow.ok_or(WrapSynthError::InvalidValue)?;
    let bond = auction.bond;
    let mut refunded = 0u64;
    if bond > 0 {
        let vault_key = auction.vault;
        let seeds: &[&[u8]] = &[AUCTION_SEED, vault_key.as_ref(), &[auction.bump]];
        // M5: a kick can only open against a vault that objectively fails
        // coverage, so a cure during grace means the kicker did exactly what the
        // system exists to incentivize. The bond refund is UNCONDITIONAL on cure
        // paths: callers must supply the kicker's PendingReturns PDA (created at
        // kick time) and the program collateral pool, so the LP cannot keep the
        // bond by omitting an account — omitting it fails the cure transaction.
        // The refund is credited into the pending-returns system rather than a
        // plain token transfer so it cannot be blocked by a closed kicker ATA.
        // Freeze/forfeit paths pass None and still send the bond to the vault.
        if let (Some(pr), Some(pool)) = (kicker_pending_returns, program_collateral_pool) {
            let (expected_pda, expected_bump) = Pubkey::find_program_address(
                &[PENDING_RETURNS_SEED, auction.kicker.as_ref()],
                &crate::ID,
            );
            require!(pr.key() == expected_pda, WrapSynthError::InvalidValue);
            require!(pr.owner == auction.kicker, WrapSynthError::Unauthorized);
            require!(pr.bump == expected_bump, WrapSynthError::InvalidValue);
            transfer_collateral_signed(
                collateral_token_program,
                bond_escrow,
                collateral_mint,
                pool,
                &auction.to_account_info(),
                seeds,
                bond,
                COLLATERAL_TOKEN_DECIMALS,
            )?;
            pr.collateral_amount = pr
                .collateral_amount
                .checked_add(bond)
                .ok_or(WrapSynthError::MathOverflow)?;
            refunded = bond;
        } else {
            transfer_collateral_signed(
                collateral_token_program,
                bond_escrow,
                collateral_mint,
                vault_collateral_escrow,
                &auction.to_account_info(),
                seeds,
                bond,
                COLLATERAL_TOKEN_DECIMALS,
            )?;
            vault.collateral_amount = vault
                .collateral_amount
                .checked_add(bond)
                .ok_or(WrapSynthError::MathOverflow)?;
        }
    }

    auction.active = false;
    auction.kicker = Pubkey::default();
    auction.bond = 0;
    auction.offered_collateral = 0;
    auction.auction_opened = false;
    vault.last_kick_resolved = Clock::get()?.unix_timestamp;
    vault.kick_active = false;
    msg!(
        "Kick cancelled by LP action (bond refund {}): {}",
        refunded,
        vault.lp_address
    );
    Ok(refunded)
}

/// Current kick phase from wall-clock. Before open_auction, the post-grace
/// keeper-work period is non-biddable OpenDelay but consumes no auction time:
/// the protective open delay and price curve start only when the auction is
/// actually opened (L3).
pub fn kick_phase(auction: &Auction) -> KickPhase {
    let now = Clock::get().map(|c| c.unix_timestamp).unwrap_or(0);
    if now < auction.kick_time + KICK_GRACE_SECONDS {
        return KickPhase::Grace;
    }
    if !auction.auction_opened || auction.open_time == 0 {
        // Liveness fallback: an auction that never opens can still resolve after
        // the original worst-case kick timeline. A successful open resets
        // auction_end and starts the full bidder clock from open_time.
        if auction.auction_end != 0 && now >= auction.auction_end {
            return KickPhase::Ended;
        }
        return KickPhase::OpenDelay;
    }
    if now < auction.open_time + AUCTION_OPEN_DELAY_SECONDS {
        return KickPhase::OpenDelay;
    }
    if now < auction.auction_end {
        return KickPhase::Active;
    }
    KickPhase::Ended
}

/// Canonical vault PDA key.
pub fn vault_key_for(vault: &Vault) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, vault.lp_address.as_ref()], &crate::ID).0
}

// ─── withdraw_collateral ─────────────────────────────────────────────────────

pub fn withdraw_collateral(ctx: Context<WithdrawCollateral>, amount: u64) -> Result<()> {
    require!(amount > 0, WrapSynthError::ZeroAmount);
    let vault_authority_info = ctx.accounts.vault.to_account_info();
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        vault.pending_mint_count == 0,
        WrapSynthError::PendingMintLock
    );
    require!(
        free_collateral(vault) >= amount,
        WrapSynthError::InsufficientCollateral
    );

    let global = &ctx.accounts.global_state.load()?;
    // Burn debt is backed by its own excluded lock, just like engaged mint debt
    // is backed by the mint key bond. Excluding both sides keeps withdrawal
    // coverage consistent and prevents small in-flight burns from freezing LP
    // collateral withdrawals.
    let obligations = get_actual_debt(vault.normalized_debt, global.global_debt_index)
        .saturating_sub(vault.pending_burn_debt)
        .saturating_add(vault.pending_debt);
    let threshold = coverage_threshold(&mut ctx.accounts.market_pool, vault)?;
    let new_collateral = vault.collateral_amount - amount;
    if obligations > 0 {
        let free_after = new_collateral.saturating_sub(vault.locked_collateral);
        let backing_after =
            free_after.saturating_add(deployed_collateral_backing(&ctx.accounts.market_pool, vault));
        let required = required_collateral(obligations, threshold);
        require!(
            backing_after >= required,
            WrapSynthError::InsufficientCollateral
        );
        if vault.deployed_collateral > 0 {
            let min_idle = (required as u128).saturating_mul(MIN_IDLE_REDEMPTION_BPS as u128)
                / BPS_DENOMINATOR as u128;
            require!(
                free_after as u128 >= min_idle,
                WrapSynthError::InsufficientLPBuffer
            );
        }
    }

    vault.collateral_amount = new_collateral;
    let seeds: &[&[u8]] = &[VAULT_SEED, vault.lp_address.as_ref(), &[vault.bump]];
    transfer_collateral_signed(
        &ctx.accounts.collateral_token_program,
        &ctx.accounts.vault_collateral_escrow.to_account_info(),
        &ctx.accounts.collateral_mint.to_account_info(),
        &ctx.accounts.lp_collateral_ata.to_account_info(),
        &vault_authority_info,
        seeds,
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;
    msg!(
        "Withdrew {} collateral from vault {}",
        amount,
        vault.lp_address
    );
    Ok(())
}

// ─── repay_debt ──────────────────────────────────────────────────────────────

pub fn repay_debt(ctx: Context<RepayDebt>, wsxmr_amount: u64) -> Result<()> {
    require!(wsxmr_amount > 0, WrapSynthError::ZeroAmount);
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);

    let global_debt_index = ctx.accounts.global_state.load()?.global_debt_index;
    let debt = get_actual_debt(vault.normalized_debt, global_debt_index);
    require!(debt > 0, WrapSynthError::InsufficientDebt);
    // In-flight burns already reserve the right to settle this much debt. The LP
    // cannot repay that portion too — doing so burns LP wsXMR without reducing a
    // real remaining obligation once the burn settles.
    let repayable = debt
        .saturating_sub(vault.pending_burn_debt)
        .saturating_sub(vault.abandoned_burn_debt);
    require!(repayable > 0, WrapSynthError::InsufficientDebt);

    let had_active_kick = vault.kick_active;
    if had_active_kick {
        require!(ctx.accounts.auction.is_some(), WrapSynthError::InvalidValue);
        let auction = ctx.accounts.auction.as_ref().unwrap();
        require!(auction.active, WrapSynthError::NoActiveKick);
        require!(
            auction.vault == vault_key_for(vault),
            WrapSynthError::InvalidValue
        );
        require!(
            ctx.accounts.vault_collateral_escrow.is_some(),
            WrapSynthError::InvalidValue
        );
        require!(
            ctx.accounts.collateral_mint.is_some()
                && ctx.accounts.collateral_token_program.is_some(),
            WrapSynthError::InvalidCollateralAccount
        );
        require!(
            ctx.accounts.collateral_mint.as_ref().unwrap().key()
                == ctx.accounts.global_state.load()?.collateral_mint,
            WrapSynthError::InvalidCollateralAccount
        );
        if kick_phase(auction) != KickPhase::Grace {
            require!(wsxmr_amount >= repayable, WrapSynthError::InsufficientDebt);
        }
    }

    let repay_amount = wsxmr_amount.min(repayable);
    burn_tokens(
        CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            BurnCpi {
                mint: ctx.accounts.wsxmr_mint.to_account_info(),
                from: ctx.accounts.lp_wsxmr_ata.to_account_info(),
                authority: ctx.accounts.lp.to_account_info(),
            },
        ),
        repay_amount,
    )?;

    let normalized_repay = (repay_amount as u128)
        .checked_mul(DEBT_INDEX_PRECISION as u128)
        .unwrap_or(u128::MAX)
        / global_debt_index as u128;
    vault.normalized_debt = if normalized_repay as u64 > vault.normalized_debt {
        0
    } else {
        vault.normalized_debt - normalized_repay as u64
    };
    let global = &mut ctx.accounts.global_state.load_mut()?;
    global.global_total_debt = global.global_total_debt.saturating_sub(repay_amount);

    // Repay cancels a kick only when the post-repay vault is objectively
    // covered. Full repayment trivially satisfies this; partial GRACE repayment
    // can still cancel if enough collateral backing remains.
    if had_active_kick {
        let (threshold, risk) = coverage_threshold_with_risk(&mut ctx.accounts.market_pool, vault)?;
        let post_debt = get_actual_debt(vault.normalized_debt, global_debt_index);
        // Match deposit-cure accounting: full debt is the obligation and only
        // the exact in-flight burn reserve is added back to backing.
        let obligations = post_debt;
        if kick_backing(&ctx.accounts.market_pool, vault, risk.active)
            >= required_collateral(obligations, threshold)
        {
            // M5: the refund accounts are mandatory — the LP cannot cure
            // while starving the kicker's bond refund.
            require!(
                ctx.accounts.kicker_pending_returns.is_some()
                    && ctx.accounts.program_collateral_pool.is_some(),
                WrapSynthError::InvalidValue
            );
            let auction = ctx.accounts.auction.as_mut().unwrap();
            let refunded = cancel_kick_bond_to_lp(
                vault,
                auction,
                ctx.accounts.bond_escrow.as_ref(),
                &ctx.accounts
                    .collateral_mint
                    .as_ref()
                    .unwrap()
                    .to_account_info(),
                &ctx.accounts
                    .vault_collateral_escrow
                    .as_ref()
                    .unwrap()
                    .to_account_info(),
                &ctx.accounts.collateral_token_program.as_ref().unwrap(),
                ctx.accounts
                    .kicker_pending_returns
                    .as_mut()
                    .map(|b| &mut **b),
                ctx.accounts.program_collateral_pool.as_ref(),
            )?;
            if refunded > 0 {
                global.global_pending_collateral = global
                    .global_pending_collateral
                    .checked_add(refunded)
                    .ok_or(WrapSynthError::MathOverflow)?;
            }
        }
    }

    if vault.frozen && vault.normalized_debt == 0 {
        vault.frozen = false;
    }
    msg!(
        "Debt repaid on vault {}: {}",
        vault.lp_address,
        repay_amount
    );
    Ok(())
}

// ─── configuration ───────────────────────────────────────────────────────────

pub fn set_threshold(ctx: Context<UpdateVaultConfig>, threshold: u128) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        threshold >= MIN_THRESHOLD_COLLATERAL,
        WrapSynthError::BelowMinThreshold
    );
    require!(
        threshold <= MAX_THRESHOLD_COLLATERAL,
        WrapSynthError::AboveMaxThreshold
    );
    vault.threshold_lamports_per_wsxmr = threshold;
    Ok(())
}

pub fn set_max_mint_wsxmr(ctx: Context<UpdateVaultConfig>, max_wsxmr: u64) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    vault.max_mint_wsxmr = max_wsxmr;
    Ok(())
}

pub fn set_mint_griefing_deposit(ctx: Context<UpdateVaultConfig>, deposit: u64) -> Result<()> {
    ctx.accounts.vault.mint_griefing_deposit = deposit;
    Ok(())
}

pub fn set_vault_market_metrics(
    ctx: Context<UpdateVaultConfig>,
    mint_fee_bps: u16,
    burn_reward_bps: u16,
) -> Result<()> {
    require!(
        (mint_fee_bps as u64) <= MAX_MARGIN_BPS && (burn_reward_bps as u64) <= MAX_MARGIN_BPS,
        WrapSynthError::ExceedsMaxMargin
    );
    ctx.accounts.vault.mint_fee_bps = mint_fee_bps;
    ctx.accounts.vault.burn_reward_bps = burn_reward_bps;
    Ok(())
}

pub fn set_min_burn_amount(ctx: Context<UpdateVaultConfig>, min_amount: u64) -> Result<()> {
    // The LP may size operational minimums but must not be able to close the
    // holder exit altogether (M5). Zero retains the protocol-wide default.
    require!(
        min_amount <= MAX_MIN_BURN_AMOUNT,
        WrapSynthError::InvalidConfig
    );
    ctx.accounts.vault.min_burn_amount = min_amount;
    Ok(())
}

pub fn set_mint_timeout(ctx: Context<UpdateVaultConfig>, seconds: i64) -> Result<()> {
    require!(
        seconds >= MIN_MINT_TIMEOUT_SECONDS && seconds <= MAX_MINT_TIMEOUT_SECONDS,
        WrapSynthError::InvalidConfig
    );
    ctx.accounts.vault.mint_timeout_seconds = seconds;
    Ok(())
}

pub fn set_burn_timeout(ctx: Context<UpdateVaultConfig>, seconds: i64) -> Result<()> {
    require!(
        seconds >= MIN_BURN_TIMEOUT_SECONDS && seconds <= MAX_BURN_TIMEOUT_SECONDS,
        WrapSynthError::InvalidConfig
    );
    ctx.accounts.vault.burn_timeout_seconds = seconds;
    Ok(())
}

fn set_minter_whitelist_internal(
    vault: &mut Vault,
    minter: Pubkey,
    whitelisted: bool,
) -> Result<()> {
    let count = vault.whitelisted_minter_count as usize;
    let mut idx = None;
    for i in 0..count {
        if vault.whitelisted_minters[i] == minter {
            idx = Some(i);
            break;
        }
    }
    if whitelisted {
        if idx.is_none() {
            require!(
                count < MAX_WHITELISTED_MINTERS,
                WrapSynthError::MaxVaultsReached
            );
            vault.whitelisted_minters[count] = minter;
            vault.whitelisted_minter_count = (count + 1) as u32;
        }
    } else if let Some(i) = idx {
        let last = count - 1;
        if i != last {
            vault.whitelisted_minters[i] = vault.whitelisted_minters[last];
        }
        vault.whitelisted_minters[last] = Pubkey::default();
        vault.whitelisted_minter_count = last as u32;
    }
    Ok(())
}

pub fn set_minter_whitelist(
    ctx: Context<UpdateVaultConfig>,
    minter: Pubkey,
    whitelisted: bool,
) -> Result<()> {
    require!(minter != Pubkey::default(), WrapSynthError::ZeroAddress);
    set_minter_whitelist_internal(&mut ctx.accounts.vault, minter, whitelisted)
}

pub fn batch_set_minter_whitelist(
    ctx: Context<UpdateVaultConfig>,
    minters: Vec<Pubkey>,
    whitelisted: bool,
) -> Result<()> {
    for minter in minters {
        require!(minter != Pubkey::default(), WrapSynthError::ZeroAddress);
        set_minter_whitelist_internal(&mut ctx.accounts.vault, minter, whitelisted)?;
    }
    Ok(())
}

pub fn deactivate_vault(ctx: Context<DeactivateVault>) -> Result<()> {
    let vault = &mut ctx.accounts.vault;
    require!(vault.active, WrapSynthError::VaultNotActive);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        vault.normalized_debt == 0 && vault.pending_debt == 0 && vault.pending_burn_debt == 0,
        WrapSynthError::InsufficientDebt
    );
    require!(
        vault.collateral_amount == 0
            && vault.locked_collateral == 0
            && vault.burn_locked_collateral == 0
            && vault.deployed_collateral == 0
            && vault.deployed_wsxmr == 0
            && vault.co_lp_shares == 0,
        WrapSynthError::InsufficientCollateral
    );
    require!(
        vault.active_burn_count == 0,
        WrapSynthError::UnresolvedBurns
    );
    require!(
        vault.pending_mint_count == 0,
        WrapSynthError::PendingMintLock
    );
    vault.active = false;
    Ok(())
}

/// Reactivate a previously deactivated vault. Vault accounts are permanent
/// PDAs (their collateral escrow is permanent too), so deactivation must be a
/// reversible operational state rather than a one-way loss of the LP key.
pub fn reactivate_vault(ctx: Context<ReactivateVault>) -> Result<()> {
    let allowlist_enabled = ctx.accounts.global_state.load()?.vault_allowlist_enabled != 0;
    if allowlist_enabled {
        let entry = ctx
            .accounts
            .vault_allowlist_entry
            .as_ref()
            .ok_or(WrapSynthError::VaultNotAllowlisted)?;
        let (expected_entry, expected_bump) = Pubkey::find_program_address(
            &[VAULT_ALLOWLIST_SEED, ctx.accounts.lp.key().as_ref()],
            &crate::ID,
        );
        require!(
            entry.key() == expected_entry
                && entry.lp == ctx.accounts.lp.key()
                && entry.bump == expected_bump
                && entry.allowed,
            WrapSynthError::VaultNotAllowlisted
        );
    }

    let vault = &mut ctx.accounts.vault;
    require!(!vault.active, WrapSynthError::VaultAlreadyExists);
    require!(!vault.kick_active, WrapSynthError::KickActive);
    require!(!vault.frozen, WrapSynthError::VaultFrozen);
    require!(
        vault.normalized_debt == 0 && vault.pending_debt == 0 && vault.pending_burn_debt == 0,
        WrapSynthError::InsufficientDebt
    );
    require!(
        vault.collateral_amount == 0
            && vault.locked_collateral == 0
            && vault.burn_locked_collateral == 0
            && vault.deployed_collateral == 0
            && vault.deployed_wsxmr == 0
            && vault.co_lp_shares == 0,
        WrapSynthError::InsufficientCollateral
    );
    require!(
        vault.active_burn_count == 0,
        WrapSynthError::UnresolvedBurns
    );
    require!(
        vault.pending_mint_count == 0,
        WrapSynthError::PendingMintLock
    );
    vault.active = true;
    msg!("Vault reactivated for LP: {}", ctx.accounts.lp.key());
    Ok(())
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct CreateVault<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(init, payer = lp, space = Vault::LEN, seeds = [VAULT_SEED, lp.key().as_ref()], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    /// Governance allowlist entry for this LP. Pass null only when the global
    /// allowlist is disabled; the handler performs full PDA/owner validation.
    pub vault_allowlist_entry: Option<Box<Account<'info, VaultAllowlistEntry>>>,
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(
        init,
        payer = lp,
        seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()],
        bump,
        token::mint = collateral_mint,
        token::authority = vault,
        token::token_program = collateral_token_program,
    )]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DepositCollateral<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = lp_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = lp_collateral_ata.owner == lp.key() @ WrapSynthError::Unauthorized)]
    pub lp_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Option<Box<Account<'info, Auction>>>,
    /// CHECK: optional auction bond token account — validated by seeds and by token constraints when passed
    #[account(mut, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump)]
    pub bond_escrow: Option<AccountInfo<'info>>,
    /// Kicker's PendingReturns PDA — mandatory on a grace cure (M5): the bond
    /// refund is unconditional and cannot be starved by omitting the account.
    #[account(mut)]
    pub kicker_pending_returns: Option<Box<Account<'info, PendingReturns>>>,
    /// CHECK: program collateral pool backing pending-returns credits — seeds-validated
    #[account(mut, seeds = [PROGRAM_COLLATERAL_SEED], bump)]
    pub program_collateral_pool: Option<AccountInfo<'info>>,
    pub collateral_token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct WithdrawCollateral<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,
    #[account(constraint = collateral_mint.key() == global_state.load()?.collateral_mint @ WrapSynthError::InvalidCollateralAccount)]
    pub collateral_mint: Box<Account<'info, CollateralMint>>,
    #[account(mut, constraint = lp_collateral_ata.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = lp_collateral_ata.owner == lp.key() @ WrapSynthError::Unauthorized)]
    pub lp_collateral_ata: Box<Account<'info, CollateralTokenAccount>>,
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump, constraint = vault_collateral_escrow.mint == collateral_mint.key() @ WrapSynthError::InvalidCollateralAccount, constraint = vault_collateral_escrow.owner == vault.key() @ WrapSynthError::InvalidCollateralAccount)]
    pub vault_collateral_escrow: Box<Account<'info, CollateralTokenAccount>>,
    pub collateral_token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RepayDebt<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,

    #[account(mut, seeds = [MARKET_POOL_SEED], bump = market_pool.bump)]
    pub market_pool: Box<Account<'info, crate::state::MarketPool>>,
    #[account(mut, constraint = wsxmr_mint.key() == global_state.load()?.wsxmr_mint @ WrapSynthError::InvalidWsxmrAccount)]
    pub wsxmr_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, constraint = lp_wsxmr_ata.mint == wsxmr_mint.key() @ WrapSynthError::InvalidWsxmrAccount, constraint = lp_wsxmr_ata.owner == lp.key() @ WrapSynthError::Unauthorized)]
    pub lp_wsxmr_ata: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds = [AUCTION_SEED, vault.key().as_ref()], bump = auction.bump)]
    pub auction: Option<Box<Account<'info, Auction>>>,
    /// CHECK: optional bond token escrow validated by seeds when passed
    #[account(mut, seeds = [AUCTION_BOND_SEED, vault.key().as_ref()], bump)]
    pub bond_escrow: Option<AccountInfo<'info>>,
    /// Kicker's PendingReturns PDA — mandatory on a grace cure (M5): the bond
    /// refund is unconditional and cannot be starved by omitting the account.
    #[account(mut)]
    pub kicker_pending_returns: Option<Box<Account<'info, PendingReturns>>>,
    /// CHECK: program collateral pool backing pending-returns credits — seeds-validated
    #[account(mut, seeds = [PROGRAM_COLLATERAL_SEED], bump)]
    pub program_collateral_pool: Option<AccountInfo<'info>>,
    /// CHECK: optional vault collateral token account validated by seeds when passed
    #[account(mut, seeds = [VAULT_COLLATERAL_SEED, vault.key().as_ref()], bump)]
    pub vault_collateral_escrow: Option<AccountInfo<'info>>,
    pub collateral_mint: Option<Box<Account<'info, CollateralMint>>>,
    pub collateral_token_program: Option<Program<'info, Token>>,
    pub token_program: Program<'info, Token2022>,
}

#[derive(Accounts)]
pub struct UpdateVaultConfig<'info> {
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized, constraint = vault.active @ WrapSynthError::VaultNotActive)]
    pub vault: Box<Account<'info, Vault>>,
}

#[derive(Accounts)]
pub struct DeactivateVault<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
}

#[derive(Accounts)]
pub struct ReactivateVault<'info> {
    #[account(mut)]
    pub lp: Signer<'info>,
    #[account(mut, seeds = [VAULT_SEED, lp.key().as_ref()], bump = vault.bump, constraint = vault.lp_address == lp.key() @ WrapSynthError::Unauthorized)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(seeds = [GLOBAL_STATE_SEED], bump)]
    pub global_state: AccountLoader<'info, GlobalState>,
    /// Governance allowlist entry for this LP. Pass null only when the global
    /// allowlist is disabled; the handler performs full PDA/owner validation.
    pub vault_allowlist_entry: Option<Box<Account<'info, VaultAllowlistEntry>>>,
}
