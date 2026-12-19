/// Protocol constants — Solana-native endogenous-market variant.
///
/// Collateral is 9-decimal Wrapped SOL (SPL NATIVE_MINT, So11111...11112 — no
/// freeze or mint authority). wsXMR uses 8 decimals. Collateral amounts in
/// state are always raw lamports; thresholds are lamports per 1e8 wsXMR.
/// No external price feed or centralized WXMR market is trusted.

// Build-profile marker exposed by a read-only instruction. Deployment tooling
// must reject a test-lifecycle binary even if the shared target/deploy artifact
// was accidentally reused. These values are compile-time constants, not state.
pub const BUILD_PROFILE_PRODUCTION: u8 = 1;
pub const BUILD_PROFILE_TEST_LIFECYCLE: u8 = 2;
#[cfg(feature = "test-lifecycle")]
pub const BUILD_PROFILE: u8 = BUILD_PROFILE_TEST_LIFECYCLE;
#[cfg(not(feature = "test-lifecycle"))]
pub const BUILD_PROFILE: u8 = BUILD_PROFILE_PRODUCTION;

// Precision constants
pub const WSXMR_DECIMALS: u64 = 100_000_000; // 1e8
pub const COLLATERAL_DECIMALS: u64 = 1_000_000_000; // 1e9 (WSOL / lamports)
pub const COLLATERAL_TOKEN_DECIMALS: u8 = 9;
pub const DEBT_INDEX_PRECISION: u64 = 1_000_000_000_000_000_000; // 1e18
pub const XMR_TO_WSXMR_DIVISOR: u64 = 10_000; // 1e4 (12 dec → 8 dec)
pub const RATIO_PRECISION: u64 = 100;

// Lock ratios (EVM wsXmrStorage parity)
pub const MINT_LOCK_RATIO: u64 = 110; // key bond / par lock = 110% of par collateral
pub const BURN_LOCK_MULTIPLIER_BPS: u64 = 13_000; // 1.3× proportional burn lock

/// Conservative static floor under LP threshold quotes: 15 SOL (15_000_000_000
/// lamports) per 1 wsXMR. Calibrated 2026-12-15: 30-day high XMR/SOL ratio was
/// ~7.35, so 1.5x that high is ~11.02 SOL — 15 SOL is ~2.04x the high. Chosen
/// over 12 SOL using the economic stress evidence (solana/economic-stress):
/// in the moderate combined SOL -45% / XMR +30% shock, floor 12 left minimum
/// economic coverage at 0.958 while 15 cleared full coverage at 1.164. This
/// floor binds permanently (even with the endogenous oracle active), so it is
/// the minimum backing per wsXMR for the life of this binary; activation can
/// impose a higher market-priced threshold, never a lower one.
pub const MIN_THRESHOLD_COLLATERAL: u128 = 15_000_000_000;

/// Absolute ceiling for LP-declared thresholds: 1e15 lamports (1,000,000 SOL)
/// per wsXMR. This is far above any plausible par quote but keeps the u128
/// par-math domain finite; above it multiplication overflow must never be
/// allowed to collapse a collateral requirement to zero.
pub const MAX_THRESHOLD_COLLATERAL: u128 = 1_000_000_000_000_000;

// ─── Kick auction timing (EVM parity in production; shortened in tests) ────
#[cfg(feature = "test-lifecycle")]
pub const KICK_GRACE_SECONDS: i64 = 15;
#[cfg(not(feature = "test-lifecycle"))]
pub const KICK_GRACE_SECONDS: i64 = 3_600;
#[cfg(feature = "test-lifecycle")]
pub const KICK_COOLDOWN_SECONDS: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const KICK_COOLDOWN_SECONDS: i64 = 21_600;
#[cfg(feature = "test-lifecycle")]
pub const AUCTION_DURATION_SECONDS: i64 = 60;
#[cfg(not(feature = "test-lifecycle"))]
pub const AUCTION_DURATION_SECONDS: i64 = 86_400;
#[cfg(feature = "test-lifecycle")]
pub const AUCTION_OPEN_DELAY_SECONDS: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const AUCTION_OPEN_DELAY_SECONDS: i64 = 1_800;
pub const KICK_BOND_BPS: u64 = 200; // 2% of vault collateral backing
/// Absolute spam floor for kick bonds: 0.05 SOL (50_000_000 lamports).
pub const KICK_BOND_MIN_COLLATERAL: u64 = 50_000_000;
pub const HAIRCUT_START_BPS: u64 = 10_000;
pub const HAIRCUT_FLOOR_BPS: u64 = 500;
pub const CHIP_BPS: u64 = 50;
pub const KICK_SANE_BPS: u64 = 8_000;
/// Static-mode liquidation threshold as a fraction of the vault's declared par
/// terms. Minting is allowed at 100% of declared backing, but a kick requires
/// backing below 80% — mirroring the endogenous 150/120 mint/liquidation spread
/// and preventing ordinary in-flight handshakes or small market drift from
/// making an at-capacity vault kickable.
pub const STATIC_LIQUIDATION_BPS: u64 = 8_000;
/// Permissionless expiry window for abandoned burn proposals. After this window
/// the unclaimed wsXMR restoration is closed and the corresponding vault debt is
/// extinguished, bounding the declined-proposal griefing vector.
#[cfg(feature = "test-lifecycle")]
pub const ABANDONED_CLAIM_WINDOW: i64 = 120;
#[cfg(not(feature = "test-lifecycle"))]
pub const ABANDONED_CLAIM_WINDOW: i64 = 30 * 86_400;

// Timeouts (seconds)
#[cfg(feature = "test-lifecycle")]
pub const LP_CLAIM_WINDOW: i64 = 20;
#[cfg(not(feature = "test-lifecycle"))]
pub const LP_CLAIM_WINDOW: i64 = 14_400; // 4 hours — mainnet inclusion/restart margin
#[cfg(feature = "test-lifecycle")]
pub const MINT_READY_EXTENSION: i64 = 90;
#[cfg(not(feature = "test-lifecycle"))]
pub const MINT_READY_EXTENSION: i64 = 7_200;
#[cfg(feature = "test-lifecycle")]
pub const BURN_COMMIT_TIMEOUT: i64 = 30;
#[cfg(not(feature = "test-lifecycle"))]
pub const BURN_COMMIT_TIMEOUT: i64 = 7_200;
#[cfg(feature = "test-lifecycle")]
pub const BURN_FINALIZE_GRACE: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const BURN_FINALIZE_GRACE: i64 = 600;
#[cfg(feature = "test-lifecycle")]
pub const GRACE_PERIOD: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const GRACE_PERIOD: i64 = 900;

/// Gap between the last moment a secret-bearing transaction should be signed and
/// the first moment the competing branch can execute. Without it, a reveal that
/// lands one slot late fails on-chain with its secret already public. It only has
/// to outlive a blockhash (~90s); 15 minutes also covers cluster clock drift.
#[cfg(feature = "test-lifecycle")]
pub const SECRET_RACE_GRACE: i64 = 2;
#[cfg(not(feature = "test-lifecycle"))]
pub const SECRET_RACE_GRACE: i64 = 900;
/// After a burn misses a deadline, the requester alone chooses how it resolves for
/// this long. Afterwards the LP may abandon a proposal, and anyone may refund an
/// unproposed burn or park a committed one, so an absent requester cannot hold a
/// burn slot and the LP's lock forever.
#[cfg(feature = "test-lifecycle")]
pub const BURN_CHOICE_WINDOW: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const BURN_CHOICE_WINDOW: i64 = 86_400;
/// Discount on the AMM price when a proposed-but-unconfirmed burn settles in
/// collateral. The chain cannot tell whether the LP never paid or the user never
/// confirmed, so this exit must not be profitable for either side.
pub const DECLINED_SETTLEMENT_HAIRCUT_BPS: u64 = 100;
/// An unclaimed slash claim returns to the vault after this long (from the commit
/// deadline), so a requester who lost their key cannot lock LP collateral forever.
#[cfg(feature = "test-lifecycle")]
pub const SLASH_CLAIM_EXPIRY: i64 = 60;
#[cfg(not(feature = "test-lifecycle"))]
pub const SLASH_CLAIM_EXPIRY: i64 = 180 * 86_400;

// Per-vault timeout configuration
#[cfg(feature = "test-lifecycle")]
pub const MIN_MINT_TIMEOUT_SECONDS: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const MIN_MINT_TIMEOUT_SECONDS: i64 = 1_800;
pub const MAX_MINT_TIMEOUT_SECONDS: i64 = 86_400;
#[cfg(feature = "test-lifecycle")]
pub const DEFAULT_MINT_TIMEOUT_SECONDS: i64 = 30;
#[cfg(not(feature = "test-lifecycle"))]
pub const DEFAULT_MINT_TIMEOUT_SECONDS: i64 = MAX_MINT_TIMEOUT_SECONDS;
#[cfg(feature = "test-lifecycle")]
pub const MIN_BURN_TIMEOUT_SECONDS: i64 = 10;
#[cfg(not(feature = "test-lifecycle"))]
pub const MIN_BURN_TIMEOUT_SECONDS: i64 = 1_800;
pub const MAX_BURN_TIMEOUT_SECONDS: i64 = 86_400;
#[cfg(feature = "test-lifecycle")]
pub const DEFAULT_BURN_TIMEOUT_SECONDS: i64 = 30;
#[cfg(not(feature = "test-lifecycle"))]
pub const DEFAULT_BURN_TIMEOUT_SECONDS: i64 = MAX_BURN_TIMEOUT_SECONDS;

// Minter whitelist
pub const MAX_WHITELISTED_MINTERS: usize = 32;

// Endogenous market risk — ratios match the EVM reference, but observation is
// Solana-native bucketed time integration inside the program-owned market.
pub const ENDOGENOUS_MINT_RATIO: u64 = 150;
pub const ENDOGENOUS_LIQUIDATION_RATIO: u64 = 120;
pub const MIN_TWAP_WINDOW_SECONDS: u32 = 15;
pub const MAX_TWAP_WINDOW_SECONDS: u32 = 7 * 86_400;
pub const COLP_VAULT_SHARE_CAP_BPS: u64 = 9_000; // one vault ≤90% of activation floor; activation still requires ≥5% external credit
// 40% of required backing must stay idle while co-LP is open. This floor is the
// worst-case CONCURRENT redemption guarantee: burn locks are sized at 1.3x par
// and only idle collateral can back them, so a vault sitting exactly at the floor
// can still service burns for ~30% of its debt at once (40/1.3). The alternative
// — letting a burn force a co-LP unwind — was rejected for beta because positions
// are user-shared and forced unwinds are a much larger design change; instead the
// floor was raised from 20% (audit R3), accepting reduced LP capital efficiency.
pub const MIN_IDLE_REDEMPTION_BPS: u64 = 4_000;
pub const DEPLOYED_COLP_COLLATERAL_HAIRCUT_BPS: u64 = 7_000; // conservative beta haircut: count deployed collateral at 70%
pub const ORACLE_MIN_EXTERNAL_CREDIT_BPS: u64 = 500; // oracle inactive below 5% risk-weighted external liquidity credit
pub const USER_COLP_ORACLE_CREDIT_BPS: u64 = 5_000; // user co-LP wsXMR leg receives 50% external credit
pub const COLP_SPOT_TWAP_MAX_DEVIATION_BPS: u64 = 200; // 2%

// Oracle-input spike clamp. Raw spot is not fed directly into risk buckets:
// the reference price may move at most 1 basis point per second (about 0.6% per
// minute) toward the current pool price. This makes short arithmetic-TWAP spikes
// require sustained capital-at-risk instead of a few seconds of cheap manipulation.
// The local lifecycle build relaxes the clamp so its short market windows can
// pump/correct endogenous prices in seconds; build_profile/mainnet-setup prevent
// that binary from being promoted, while host tests pin the production 1bp/s value.
#[cfg(feature = "test-lifecycle")]
pub const ORACLE_MAX_PRICE_CHANGE_BPS_PER_SECOND: u64 = 10_000;
#[cfg(not(feature = "test-lifecycle"))]
pub const ORACLE_MAX_PRICE_CHANGE_BPS_PER_SECOND: u64 = 1;

// Internal constant-product market. Fees remain in reserves and accrue pro-rata
// to open shares, so no separate fee-collection or range-rebalance instruction is needed.
pub const SWAP_FEE_NUMERATOR: u128 = 997;
pub const SWAP_FEE_DENOMINATOR: u128 = 1_000;
pub const MIN_POOL_SHARES: u128 = 1_000;
pub const FEE_INDEX_PRECISION: u128 = 1_000_000_000_000_000_000; // 1e18

// Legacy co-LP range configuration is retained only for API/account compatibility.
pub const MIN_CO_LP_RANGE_BPS: u16 = 1_000;
pub const MAX_CO_LP_RANGE_BPS: u16 = 10_000;
pub const DEFAULT_CO_LP_RANGE_BPS: u16 = 2_500;

// Fee caps
pub const BPS_DENOMINATOR: u64 = 10_000;
pub const MAX_MARGIN_BPS: u64 = 1_000;

// Protocol limits
pub const MIN_BURN_AMOUNT: u64 = 1_000_000; // 0.01 wsXMR (8 decimals)
/// Upper bound for an LP-configured minimum burn. A larger value would let the
/// LP close the holder exit entirely by setting an impossible minimum.
pub const MAX_MIN_BURN_AMOUNT: u64 = WSXMR_DECIMALS; // 1 wsXMR
pub const MAX_BURN_REQUESTS_PER_VAULT: u32 = 50;
pub const INITIAL_DEBT_INDEX: u64 = 1_000_000_000_000_000_000; // 1e18

/// Governance delay before bootstrap debt-cap increases become active. The
/// test lifecycle build shortens it so localnet can exercise both steps.
#[cfg(feature = "test-lifecycle")]
pub const BOOTSTRAP_CAP_TIMELOCK_SECONDS: i64 = 5;
#[cfg(not(feature = "test-lifecycle"))]
pub const BOOTSTRAP_CAP_TIMELOCK_SECONDS: i64 = 86_400;
/// Activation window for a timelocked cap proposal. A stale proposal cannot be
/// activated indefinitely after market or exposure conditions have changed.
#[cfg(feature = "test-lifecycle")]
pub const BOOTSTRAP_CAP_PROPOSAL_TTL_SECONDS: i64 = 60;
#[cfg(not(feature = "test-lifecycle"))]
pub const BOOTSTRAP_CAP_PROPOSAL_TTL_SECONDS: i64 = 86_400;

/// Two-step timelock for security-flag changes that weaken holder protection:
/// enabling the endogenous oracle (re-prices every vault's liquidation
/// threshold in one transaction) and disabling the vault-creator allowlist.
/// The protective directions (oracle disable, allowlist enable) stay immediate
/// so incident response is never delayed.
#[cfg(feature = "test-lifecycle")]
pub const SECURITY_FLAG_TIMELOCK_SECONDS: i64 = 5;
#[cfg(not(feature = "test-lifecycle"))]
pub const SECURITY_FLAG_TIMELOCK_SECONDS: i64 = 86_400;

/// Activation window for a scheduled security-flag weakening. Like bootstrap
/// cap increases, stale oracle-enable/allowlist-disable proposals must be
/// re-proposed from current conditions rather than applied months later.
#[cfg(feature = "test-lifecycle")]
pub const SECURITY_FLAG_PROPOSAL_TTL_SECONDS: i64 = 60;
#[cfg(not(feature = "test-lifecycle"))]
pub const SECURITY_FLAG_PROPOSAL_TTL_SECONDS: i64 = 86_400;

/// How long a force-settled or slashed burn leaves a vault eligible for
/// permissionless co-LP recall while its idle redemption buffer is below floor.
/// The recall pays no value to the caller; it only returns the vault-owned leg
/// to the vault escrow so holder exits can continue when the LP is offline.
pub const PERMISSIONLESS_COLP_RECALL_WINDOW_SECONDS: i64 = 86_400;

pub const WSXMR_TOKEN_NAME: &str = "Wrapsynth Monero";
pub const WSXMR_TOKEN_SYMBOL: &str = "wsXMR";
pub const WSXMR_TOKEN_URI: &str = "https://wrapsynth.com/wsxmr-metadata.json";

// PDA seeds
pub const GLOBAL_STATE_SEED: &[u8] = b"global_state";
pub const VAULT_SEED: &[u8] = b"vault";
pub const MINT_REQUEST_SEED: &[u8] = b"mint_request";
pub const BURN_REQUEST_SEED: &[u8] = b"burn_request";
pub const PENDING_RETURNS_SEED: &[u8] = b"pending_returns";
pub const WSXMR_MINT_SEED: &[u8] = b"wsxmr_mint";
pub const PROGRAM_COLLATERAL_SEED: &[u8] = b"program_collateral";
pub const SOL_ESCROW_SEED: &[u8] = b"sol_escrow";
pub const VAULT_COLLATERAL_SEED: &[u8] = b"vault_collateral";
pub const AUCTION_SEED: &[u8] = b"auction";
pub const AUCTION_BOND_SEED: &[u8] = b"auction_bond";
pub const CO_LP_POSITION_SEED: &[u8] = b"co_lp_position";
pub const CO_LP_REQUEST_SEED: &[u8] = b"co_lp_request";
pub const MARKET_POOL_SEED: &[u8] = b"market_pool";
pub const MARKET_COLLATERAL_VAULT_SEED: &[u8] = b"market_collateral_vault";
pub const MARKET_WSXMR_VAULT_SEED: &[u8] = b"market_wsxmr_vault";
pub const CO_LP_REQUEST_ESCROW_SEED: &[u8] = b"co_lp_request_escrow";
pub const VAULT_ALLOWLIST_SEED: &[u8] = b"vault_allowlist";
