use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::WrapSynthError;
use crate::state::{GlobalState, Vault};
use crate::utils::math::get_actual_debt;
use anchor_lang::AccountDeserialize;

/// Reconcile global_total_debt by summing actual debts from all provided vault PDAs.
///
/// Restricted to `global_state.authority`. Every remaining account must be a
/// unique, program-owned canonical `Vault` PDA so neither unauthorized callers
/// nor spoofed/duplicate/omitted accounts can corrupt `global_total_debt` (which
/// gates `bootstrap_debt_cap`).
pub fn reconcile_global_debt(ctx: Context<ReconcileGlobalDebt>) -> Result<()> {
    let global = &mut ctx.accounts.global_state.load_mut()?;
    require!(
        ctx.accounts.authority.key() == global.authority,
        WrapSynthError::OnlyDeployer
    );
    let old_debt = global.global_total_debt;
    require!(
        old_debt == 0 || !ctx.remaining_accounts.is_empty(),
        WrapSynthError::InvalidValue
    );
    require!(
        ctx.remaining_accounts.len() as u64 == global.vault_count,
        WrapSynthError::InvalidValue
    );

    let mut computed_debt: u64 = 0;
    for (idx, account_info) in ctx.remaining_accounts.iter().enumerate() {
        for prev in &ctx.remaining_accounts[..idx] {
            require!(
                prev.key() != account_info.key(),
                WrapSynthError::InvalidValue
            );
        }
        require!(
            account_info.owner == &crate::ID,
            WrapSynthError::VaultDoesNotExist
        );
        let data = account_info.try_borrow_data()?;
        let vault = Vault::try_deserialize(&mut &data[..])
            .map_err(|_| WrapSynthError::VaultDoesNotExist)?;
        let (expected_pda, expected_bump) = Pubkey::find_program_address(
            &[VAULT_SEED, vault.lp_address.as_ref()],
            &crate::ID,
        );
        require!(
            account_info.key() == expected_pda && vault.bump == expected_bump,
            WrapSynthError::VaultDoesNotExist
        );

        let actual = get_actual_debt(vault.normalized_debt, global.global_debt_index);
        computed_debt = computed_debt
            .checked_add(actual)
            .ok_or(WrapSynthError::MathOverflow)?;
    }

    global.global_total_debt = computed_debt;
    msg!("Global debt reconciled: {} → {}", old_debt, computed_debt);
    Ok(())
}

// ─── Accounts ────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct ReconcileGlobalDebt<'info> {
    pub authority: Signer<'info>,

    #[account(
        mut,
        seeds = [GLOBAL_STATE_SEED],
        bump,
    )]
    pub global_state: AccountLoader<'info, GlobalState>,
    // remaining_accounts: Vec<AccountInfo> of Vault PDAs
}
