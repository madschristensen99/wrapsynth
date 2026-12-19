# WrapSynth Vault Manager — Solana Program

Experimental Solana/Anchor implementation of WrapSynth: minting and burning **wsXMR** backed by **canonical 9-decimal Wrapped SOL (WSOL)** in allowlisted LP vaults during capped beta.

**No trusted third-party oracle.** The program never reads Pyth, Switchboard, RedStone, or a keeper-pushed price. Instead it uses a program-owned wsXMR/collateral constant-product market as an endogenous risk oracle: bucketed multi-window price/liquidity observations gate minting and liquidation, while bonded-kick Dutch auctions remain the collateral execution/discovery mechanism. LP-declared thresholds are collateral-unit quote floors and fallback terms, not protocol-verified solvency proofs.

---

## Architecture overview

```
programs/
  wrapsynth-vault-manager/   # Core Anchor program (Rust)
    src/
      instructions/
        initialize.rs        # GlobalState + wsXMR mint + SPL collateral configuration
        vault_management.rs  # LP vault CRUD, collateral deposit/withdraw, set_threshold,
                             # set_max_mint_wsxmr, repay_debt, kick-cancel hooks
        mint_flow.rs         # initiate_mint → provide_lp_key → set_mint_ready → reveal_secret
                             # → finalize_mint; cancel/reclaim/claim/sweep recovery paths
        burn_flow.rs         # request_burn → propose_hash → confirm_monero_lock → finalize_burn
                             # + slash/abort/force-settle/recovery paths,
                             # settle_declined_at_market, park_expired_commit, expire_slash_claim
        auction.rs           # kick → open_auction → bid → resolve_kick / reauction,
                             # resolve_burn_for_auction, backstop_vault
        co_lp.rs             # initialize_market, LP direct bootstrap, request/fulfill/cancel,
                             # unwind, swap, and internal-market liquidity operations
        withdrawals.rs       # pending-return initialization/withdrawal
        reconciliation.rs    # reconcile_global_debt across vaults
      state/                 # GlobalState, Vault, MintRequest, BurnRequest,
                             # PendingReturns, Auction, MarketPool
      utils/market.rs        # exact bucketed endogenous price/liquidity sampling
      utils/math.rs          # threshold/par/debt-index helpers
      constants.rs           # PDA seeds, ratios, timing, endogenous-market constants
```

The Solana port is deliberately **not** an Orca/Uniswap clone. The deciding requirement is not an inability to observe every external AMM — Raydium CPMM/CLMM and Meteora DLMM do keep on-chain observation buffers — but the need for exact, fully instrumented transition semantics. The program-owned market accrues the pre-transition price/liquidity state before every swap or liquidity mutation, uses harmonic/minimum-side liquidity for confidence, and ties those observations directly to mint/liquidation safety. External pools are public trading/arbitrage venues; see `../../docs/PRODUCT_REQUIREMENTS.md`.

---

## Collateral, units, and thresholds

| Concept | Current meaning |
|---|---|
| Collateral | SPL token with exactly 9 decimals (`COLLATERAL_TOKEN_DECIMALS = 9`); production accepts only canonical WSOL/`NATIVE_MINT` |
| wsXMR | 8 decimals |
| `threshold` | Raw collateral base units per `1e8` wsXMR, declared by the LP. Static floor: `MIN_THRESHOLD_COLLATERAL` |
| `par(wsxmr)` | `wsxmr × threshold / 1e8` in collateral base units |
| Mint key bond | `par × MINT_LOCK_RATIO` (110%) at the effective coverage threshold |
| Burn lock | Proportional idle collateral lock using `BURN_LOCK_MULTIPLIER_BPS` (1.3×), with par-sufficiency checks at the request's effective threshold |
| External price feeds | None |

Several Rust names are legacy and still say `lamports` (for example `threshold_lamports_per_wsxmr`, `par_lamports`, and some comments). Treat those names as **collateral base units**, not SOL lamports; the implementation was migrated from native SOL collateral to SPL collateral without a full identifier rename.

## Endogenous market risk

`MarketPool` stores collateral/wsXMR reserves, total liquidity shares, protocol co-LP shares, and a ring of fixed-width risk buckets. `endogenous_risk` samples short/medium/long windows, requires minimum harmonic liquidity and current balanced depth, and caps stale historical liquidity by current shares. When active it derives:

- mint threshold: highest window price × 150%, rounded conservatively and never below the static floor
- liquidation threshold: lowest window price × 120%
- inactive/unavailable windows: fail closed, leaving conservative static/fallback terms

Activation requires both the market floors/external-credit conditions and the authority-held `oracle_enabled` flag. Bootstrap debt caps bind in BOTH modes; activation changes pricing evidence, not the beta exposure limit.

`coverage_threshold` is `max(vault.declared_threshold, endogenous_mint_threshold)` when active. Market-priced liquidation counts idle free collateral plus a conservative 70%-haircut, TWAP-anchored valuation of only the vault-owned collateral leg; user-owned wsXMR in co-LP never counts as backing.

## Auction liquidation

Permissionless bonded kick → Dutch collateral-offer auction, mirroring EVM semantics:

```
kick(vault)                 # posts KICK_BOND; objectively coverage-gated when endogenous risk is active
  → GRACE window            # LP can cancel only by restoring effective coverage
  → open_auction            # requires in-flight requests resolved + co-LP unwound; bumps nonces
  → ACTIVE auction          # bid burns full vault debt and receives X(t)% of offered collateral
                            # X(t) ascends linearly 5% → 100%
  → ENDED, no bid           # resolve_kick freezes; backstop_vault can rescue
reauction                   # one retry of price discovery
```

`open_auction` settles in-flight requests before seizure and bumps request nonces so stale requests cannot execute against the post-liquidation vault. Wrongful-kick semantics are fallback-mode legacy logic; under active endogenous triggering the auction result is execution discovery rather than ex-post oracle judgement.

Interactive burns close while a vault is kicked/frozen. Holder exit is atomic `redeem_par`, capped at `min(par, pro-rata redeemable backing)`; it cannot pay a premium or let a self-kicking LP drain collateral for dust wsXMR. Once the auction is open, redemptions shrink `offered_collateral` one-for-one.

## Burn termination and AMM-priced exits

Burn requests are permanent nullifier accounts, but their economic state must terminate. `request_burn` rejects Ed25519 payout keys that are not canonical prime-order points and enforces a minimum size of at least vault debt ÷ 50 (also bounded by the protocol/vault minimums), so 50 dust requests cannot occupy every burn slot.

After a burn deadline the requester has an exclusive choice window (`BURN_CHOICE_WINDOW`, 24h production / 10s lifecycle tests):

- unproposed: the requester can `abort_burn` for wsXMR or `force_settle_burn` at par; after the window anyone may `abort_burn`, with the wsXMR always returned to the requester;
- proposed but unconfirmed: the requester can `resolve_declined_proposal` for wsXMR or `settle_declined_at_market` for collateral. The market exit pays `amount × min(price_at_request,current_amm_settlement_price) × 0.99`, capped at request-time par. `amm_settlement_price` is the lowest fully usable 2h/6h/24h average of the program-owned pool — never spot or an external oracle — and does not depend on `oracle_enabled`;
- committed but unrevealed: the requester can `claim_slashed_collateral` at par. After finalize grace plus the choice window anyone may `park_expired_commit`, freeing the slot while keeping the par claim reserved. After `SLASH_CLAIM_EXPIRY` (180 days production / 60s tests) plus `SECRET_RACE_GRACE`, anyone may `expire_slash_claim` and return an unclaimed reservation to the vault.

`SECRET_RACE_GRACE` (15 minutes production / 2s tests) also delays cancellation/refund transitions for Ready or LP-cancelled mints so a reveal signed inside the valid window cannot be invalidated after its secret is already public.

## Solana-native co-LP and swaps

The current market is a full-range, program-owned constant-product pool:

- `initialize_market` creates the market and configures windows/floors
- LP-only `user_open_co_lp` bootstraps balanced liquidity
- third-party users escrow wsXMR through `request_co_lp`
- the LP fulfills with `fulfill_co_lp` at exact pool proportionality, or the user cancels with `cancel_co_lp_request`
- swaps execute against the internal market and accrue oracle observations before state mutation
- legacy range-configuration account fields/function names may remain for compatibility, but concentrated-range Orca Whirlpool positions are not the current mechanism

---

## Key design decisions

### `request_id` — unique client-chosen identifier
`initiate_mint`, `request_burn`, and `request_co_lp` take client-chosen nonzero `request_id` values. The chain enforces uniqueness through PDA initialization rather than a shared global nonce, so unrelated users cannot jam one another in the same slot. Client libraries derive IDs with keccak domain separation plus a local random nonce, but that exact hash formula is not a consensus requirement.

### `PendingReturns` — pre-creation pattern
`PendingReturns` per actor is created up front via `initialize_pending_returns`; `init_if_needed` was abandoned because cross-account-field PDA seeds break the `Bumps` derive.

### wsXMR mint — manual CPI init
The Token-2022 mint PDA is created via `SystemProgram::create_account` + `initialize_mint2` CPIs inside `initialize`. Anchor 0.30+'s `InterfaceAccount<Mint>` `init` path can call `InitializeMint2` twice on Token-2022 mints; the manual path avoids it.

### RefCell scoping around CPIs
Zero-copy loaders must drop their `RefMut` before CPIs that pass the account or the runtime raises `AccountBorrowFailed`.

### `test-lifecycle` cargo feature
The `test-lifecycle` feature compiles short auction/kick/timeout constants so the full lifecycle can run against `solana-test-validator` quickly. Production/devnet builds use EVM-parity timings.

---

## Build & test

### Prerequisites
- Rust + Solana BPF toolchain (`cargo build-sbf`)
- Node.js + npm
- `solana-test-validator`

### Build
```bash
cd solana/anchor-program
cargo build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml
cargo build-sbf --manifest-path programs/wrapsynth-vault-manager/Cargo.toml --features test-lifecycle
```

### Integration suite
```bash
# Terminal 1 — validator with the test-lifecycle build baked in
bash scripts/start-validator.sh

# Terminal 2
npx tsc -p tsconfig.test.json
ANCHOR_PROVIDER_URL=http://localhost:8899 \
ANCHOR_WALLET=~/.config/solana/id.json \
npx mocha -t 1000000 dist-test/tests/vault_manager.js
```

The TypeScript suite is organized as a small number of long lifecycle tests rather than 47 independent `it()` cases. It covers initialize, market creation, SPL collateral deposits, full mint/burn handshakes, co-LP bootstrap/request/fulfill/unwind, internal-market swaps, endogenous mint/liquidation gates, auction liquidation, withdrawal, and negative authorization/slippage cases. Rust unit tests cover math, bucket sampling, nonce invalidation, and Ed25519 verification.

### Deploy to devnet
```bash
bash scripts/deploy-devnet.sh   # anchor build → deploy → devnet-setup.js
```

Devnet now rejects legacy sBPFv0-v2 program deployments. Use Agave/Solana CLI
4.x so `cargo-build-sbf` defaults to sBPFv3; if it is not the default `solana`
binary, run `SOLANA_BIN=/path/to/agave/bin/solana bash scripts/deploy-devnet.sh`.

`devnet-setup.js` funds program escrow rent floors, initializes the program and market, and writes `devnet/devnet-config.json` for the LP server + frontend. Current devnet collateral is canonical 9-decimal WSOL; local lifecycle tests use a test-only 9-decimal mint because canonical WSOL cannot be minted locally.

---

## Program ID

`2vCLnjBEyb95nDLQLrRpy5Sx2MbyzxZepMoDf5mkefCP` (current devnet; canonical WSOL collateral, 9 decimals)

The retired pre-auction-fix deployment `38jbcSgBENeQ9xV2oqVVPYue6wdgpTBprAhJ3oUjpczZ` (6-decimal test-mint collateral) was closed on 2026-12-09 and can never be invoked again — do not use its addresses.

Keypair: `target/deploy/wrapsynth_vault_manager-keypair.json` (matches the current devnet id above; see AGENTS.md for lifecycle-test toolchain notes). The intermediate deployment `DanLmaHtXQrhYPS9bCqiTxXbyPcPuTfQK3aDGFmGXt7d` was closed to recover rent and can never be reused.

Devnet deployments remain experimental and may be ABI-incompatible across development iterations. Redeploy/reinitialize when account layouts or instruction surfaces change. The December recovery/account-closing remediation in the current working tree is newer than the live `2vCLnj…` devnet binary and is not deployed anywhere yet; do not treat the existing devnet deployment as evidence for this source. The protocol intentionally has no pause or kill-switch mechanism.
