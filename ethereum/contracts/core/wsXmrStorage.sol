// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IUniswapV3Pool} from "../interfaces/external/IUniswapV3Pool.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";
import {TickMath} from "../libraries/TickMath.sol";
import {FullMath} from "../libraries/FullMath.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title wsXmrStorage
 * @notice Shared storage layout for the wsXMR facet-based system
 * @dev All facets access state through this storage contract
 *
 * ORACLE-FREE MODEL (per docs/ORACLE_FREE_MIGRATION_SPEC.md):
 * - No external price dependency anywhere in consensus. Prices survive only as
 *   (a) negotiated terms on each mint/burn request, (b) LP self-declared
 *   collateralization quotes (Vault.thresholdSharesPerWsxmr), and (c)
 *   market-discovered settlement inside bonded-kick Dutch haircut auctions.
 * - Collateral is stored as raw underlying units NORMALIZED to 18 decimals at
 *   the boundary (collateralScale = 10^(18 - collateralDecimals)). Every
 *   threshold, lock, bond, and auction quantity is denominated in the same
 *   normalized unit — no share/asset conversion layer.
 * - pendingReturns is denominated in RAW token units (what withdrawReturns
 *   actually transfers out).
 *
 * CRITICAL: Storage layout must NEVER be modified after deployment.
 * Only append new variables at the end to maintain upgrade compatibility.
 * (This deployment is a fresh redeploy — the layout was rebuilt for v2.)
 */
contract wsXmrStorage {
    // ========== CONSTANTS ==========

    uint256 public constant RATIO_PRECISION = 100;

    // Block-based constants target ~1s blocks; deploy configs rescale per
    // chain block time (existing convention — same mechanism as timeouts).
    uint256 public constant MIN_MINT_TIMEOUT_BLOCKS = 1800; // ~30 min at 1s/block
    uint256 public constant MAX_MINT_TIMEOUT_BLOCKS = 86400; // ~24 hours at 1s/block
    uint256 public constant DEFAULT_MINT_TIMEOUT_BLOCKS = 3600; // ~1 hour
    uint256 public constant MINT_READY_EXTENSION_BLOCKS = 7200; // ~2 hours at 1s/block
    // LP liveness assumption: after a mint times out, the LP has this window to
    // reveal lpSecret (abandonKeyProvidedMint / claimGriefingDeposit) before the
    // key bond is slashed to the user. The protocol already assumes LP liveness —
    // only the LP can attest deposits (setMintReady) and un-stick XMR at the shared
    // address — so the window just defines how quickly a "live" LP must respond.
    // 3600 ≈ 1 hour at 1s/block: tolerant of brief outages/restarts,
    // short enough that a permanently dead LP's bonds still resolve.
    uint256 public constant LP_CLAIM_WINDOW_BLOCKS = 3600; // ~1 hour for LP to claim after mint expiry

    uint256 public constant MIN_BURN_TIMEOUT_BLOCKS = 1800; // ~30 min at 1s/block
    uint256 public constant MAX_BURN_TIMEOUT_BLOCKS = 86400; // ~24 hours at 1s/block
    uint256 public constant DEFAULT_BURN_TIMEOUT_BLOCKS = 3600; // ~1 hour
    uint256 public constant BURN_COMMIT_TIMEOUT_BLOCKS = 7200; // ~2 hours at 1s/block
    uint256 public constant BURN_FINALIZE_GRACE_BLOCKS = 600; // ~10 min grace for LP finalization
    uint256 public constant INTER_LP_SETTLEMENT_BLOCKS = 7200; // ~2h at 1s/block for inter-LP settlement

    uint256 public constant BPS_DENOMINATOR = 10000;
    uint256 public constant MAX_MARGIN_BPS = 1000;

    uint256 public constant MAX_BURN_REQUESTS_PER_VAULT = 50;
    uint256 public constant MAX_VAULT_COUNT = 10000;
    uint256 public constant MIN_VAULT_COLLATERAL_BPS = 100; // 1% of max vault collateral — below this, dormant vaults are evictable
    uint256 public constant MIN_BURN_AMOUNT = 1e4; // 0.0001 wsXMR
    uint256 public constant MINT_LOCK_RATIO = 110; // key bond / par lock = 110% of par collateral

    uint256 public constant XMR_TO_WSXMR_DIVISOR = 1e4;
    uint256 public constant WSXMR_DECIMALS = 1e8;

    uint256 public constant MIN_COLP_RANGE_BPS = 1000;
    uint256 internal constant COLP_VAULT_SHARE_CAP_BPS = 5000; // no vault's co-LP may exceed 50% of the activation liquidity floor
    uint256 public constant MAX_COLP_RANGE_BPS = 10000;
    uint256 public constant DEFAULT_COLP_RANGE_BPS = 2500;
    uint256 public constant DEFAULT_COLP_SLIPPAGE_BPS = 50; // 0.5%
    uint256 public constant COLP_REBALANCE_FEE_BPS = 10;
    uint256 public constant COLP_SPOT_TWAP_MAX_DEVIATION_BPS = 200; // 2% max spot-vs-TWAP spread for co-LP open
    uint256 public constant MIN_IDLE_REDEMPTION_BPS = 2000; // 20% of required backing kept idle when co-LP is open
    uint16 public constant UNISWAP_V3_FEE_TIER = 3000;

    // ========== KICK / AUCTION CONSTANTS ==========

    uint256 public constant KICK_BOND_BPS = 200; // 2% of vault collateral
    uint256 public constant KICK_GRACE_BLOCKS = 3600; // ~1h at 1s/block — LP respond window
    uint256 public constant KICK_COOLDOWN_BLOCKS = 21600; // ~6h at 1s/block — per-vault re-kick rate limit
    uint256 public constant AUCTION_DURATION_BLOCKS = 86400; // ~24h at 1s/block — Dutch window
    uint256 public constant AUCTION_OPEN_DELAY_BLOCKS = 1800; // ~30min — bid-locked LP rescue window at auction start
    uint256 public constant HAIRCUT_START_BPS = 10000; // curve end — offer reaches 100% of collateral
    uint256 public constant HAIRCUT_FLOOR_BPS = 500; // 5% — offer opens here; below-market start so discovery clears at fair X*
    uint256 public constant CHIP_BPS = 50; // kicker's cut of liquidation surplus
    uint256 public constant KICK_SANE_BPS = 8000; // wrongful-kick threshold: clearing X* ≤ 80%
    // → vault was ≥125% collateralized → bond → LP
    uint256 public constant BURN_LOCK_MULTIPLIER_BPS = 13000; // 1.3× proportional burn lock

    // ========== ENDOGENOUS MARKET RISK ENGINE ==========
    // The wsXMR/collateral pool is the protocol's endogenous price source.
    // It is used only for mint admission and liquidation triggering — never
    // for direct collateral seizure. Auction execution remains the price
    // discovery mechanism for settlement.
    uint32 public constant TWAP_SHORT_WINDOW = 7200; // 2 hours
    uint32 public constant TWAP_MEDIUM_WINDOW = 21600; // 6 hours
    uint32 public constant TWAP_LONG_WINDOW = 86400; // 24 hours
    uint256 public constant ENDOGENOUS_MINT_RATIO = 150; // target coverage
    uint256 public constant ENDOGENOUS_LIQUIDATION_RATIO = 120; // liquidation trigger
    uint16 public constant MIN_TWAP_CARDINALITY = 256;
    uint256 public constant COLP_BACKING_CREDIT_BPS = 8000; // conservative forced-unwind backing credit
    uint256 public constant MAX_COLP_POSITIONS_PER_VAULT = 24;
    uint256 public constant ORACLE_LP_UNBONDING_SECONDS = 259200; // 72h

    // Beta oracle-security model defaults. These are deliberately much less
    // circularity-punitive than the alpha model and use a 2x stress move. The
    // old alpha model compared a worst-case manipulation-cost proxy with gross
    // system debt at 150–250%, which no full-range endogenous pool can ever
    // satisfy: even 100% of supply locked as perfectly honest balanced liquidity
    // yields only sqrt(1.5)-1 ≈ 22.5% of supply value in mechanical cost. The
    // beta debt multiples are therefore debt-growth throttles, while wrongful
    // liquidation protection is primarily charged against extractable vault
    // equity through EXCESS_SECURITY_MULTIPLE_BPS.
    uint256 internal constant DEFAULT_ASSUMED_HONEST_DIRECT_BPS = 8000;
    uint256 internal constant DEFAULT_DOL_WSXMR_WEIGHT_BPS = 9000;
    uint256 internal constant DEFAULT_COLP_COLLATERAL_WEIGHT_BPS = 3000;
    uint256 internal constant DEFAULT_COLP_WSXMR_WEIGHT_BPS = 5000;
    uint256 public constant COLP_MAX_SECURITY_SHARE_BPS = 4000; // co-LP may supply at most 40% of a directional security leg
    uint256 internal constant DEFAULT_ORACLE_STRESS_RATIO_BPS = 20000; // 2x directional stress move
    uint256 internal constant DEFAULT_ORACLE_STRESS_SQRT_MINUS_ONE_BPS = 4142; // sqrt(2)-1, rounded down
    uint256 public constant ORACLE_MAX_DIVERGENCE_BPS = 1200;
    uint256 public constant ORACLE_SPOT_MAX_DEVIATION_BPS = 750;
    uint256 internal constant DEFAULT_MINT_SECURITY_MULTIPLE_BPS = 1000; // 10% of system debt value
    uint256 internal constant DEFAULT_FULL_SECURITY_MULTIPLE_BPS = 1500; // 15% of system debt value
    uint256 internal constant DEFAULT_VAULT_SECURITY_MULTIPLE_BPS = 1000; // 10% of vault debt value
    uint256 internal constant DEFAULT_EXCESS_SECURITY_MULTIPLE_BPS = 2500; // 25% of extractable vault equity
    uint256 public constant FULL_MATURITY_SECONDS = 129600; // 36h
    uint256 public constant MINT_RECOVERY_SECONDS = 7200; // 2h sustained mint-strength security
    uint256 public constant FULL_RECOVERY_SECONDS = 43200; // 12h sustained full-strength security
    uint256 public constant LAST_GOOD_TTL_SECONDS = 129600; // 36h

    // ========== EVENTS ==========

    event ReturnQueued(address indexed user, address indexed token, uint256 amount);

    /// @notice Emitted exactly once when the deployer permanently gives up its
    ///         facet-registration / selector-table / router-configuration powers.
    event DeployerOperationsLocked(address indexed deployer);

    /// @notice Emitted when an active kick is cancelled (LP rescue during grace,
    ///         or repayDebt-in-full during the auction). bondToLP = true.
    event KickCancelled(address indexed vault, address indexed kicker, uint256 bond, bool bondToLP);

    event InterLPClaimCreated(
        bytes32 indexed claimId,
        address indexed issuerVault,
        address indexed claimantVault,
        uint256 wsxmrAmount,
        bytes32 burnRequestId
    );

    // ========== ERRORS ==========

    error PendingMintLock(); // Vault has active READY mints — state-changing ops blocked
    error NoEvictableVaultFound(); // Cap reached and no dormant vaults available for eviction
    error KickActive(); // Vault has an active kick/auction — state-changing ops blocked
    error NoActiveKick(); // No kick exists on the vault
    error KickOnCooldown(); // Per-vault re-kick cooldown has not elapsed
    error BidNotOpen(); // Bid outside the active auction window (grace, open delay, or ended)
    error AuctionNotEnded(); // Auction has not reached its end block
    error VaultIsFrozen(); // Vault froze after an inconclusive auction — only rescue paths work
    error BelowMinThreshold(); // Threshold quote below the deployment's MIN_THRESHOLD floor
    error NoReauctionAvailable(); // Vault has already consumed its one reauction
    error NotLiquidatable(); // Endogenous market price does not show the vault below liquidation coverage
    error CoLPConcentrationCap(); // Vault co-LP would exceed the per-vault share of the activation liquidity floor
    error SpotPriceDeviation(); // Pool spot price deviates too far from endogenous multi-window TWAP
    error TooManyCoLPPositions(); // Vault exceeds the bounded forced-unwind valuation position limit
    error OracleDegraded(); // Divergence/stress breaker active — no new risk creation
    error BootstrapDebtCapExceeded(); // Static/bootstrap mode debt cap reached
    error OracleSecurityInsufficient(); // Projected debt would exceed measured directional manipulation cost

    // ========== ENUMS ==========

    enum OracleConfidence {
        DISABLED,
        BOOTSTRAP,
        MINT_ACTIVE,
        FULL_ACTIVE,
        DEGRADED
    }

    enum MintStatus {
        INVALID,
        PENDING,
        KEY_PROVIDED,
        READY,
        SECRET_REVEALED,
        COMPLETED,
        CANCELLED,
        EXPIRED_READY,
        KEY_CANCELLED // KEY_PROVIDED mint timed out — deposit parked awaiting LP claim via lpSecret reveal
    }

    enum BurnStatus {
        INVALID,
        REQUESTED,
        PROPOSED,
        COMMITTED,
        COMPLETED,
        SLASHED,
        CANCELLED
    }

    /// @notice Lifecycle phase of an active kick, derived from kickBlock.
    enum KickPhase {
        GRACE, // LP may cancel by restoring threshold coverage
        // (depositCollateral / repayDebt) — under-covered actions
        // still apply but the kick keeps running
        OPEN_DELAY, // bid-locked rescue window — bids revert, LP may repayDebt in full
        ACTIVE, // Dutch ascending-offer — first bid wins; clearing X* is the discovered execution price
        ENDED // auctionEnd reached with no bid — awaiting resolveKick → FROZEN
    }

    enum CoLPRequestStatus {
        INVALID,
        REQUESTED,
        COMPLETED,
        CANCELLED
    }

    // ========== STRUCTS ==========

    struct Vault {
        address lpAddress;
        uint256 collateralShares; // collateral in NORMALIZED 18-dec units
        uint256 lockedCollateral; // normalized — key bonds + burn locks (never counts as free)
        uint256 normalizedDebt;
        uint256 pendingDebt;
        uint256 thresholdSharesPerWsxmr; // LP-declared: normalized collateral units required
        // per 1e8 wsXMR of debt. Mint bound + self-declared
        // solvency line + par-settlement rate. ≥ minThreshold.
        uint256 maxMintWsxmr; // LP-quoted absolute mint cap in wsXMR (0 = uncapped)
        uint256 mintGriefingDeposit;
        uint16 mintFeeBps;
        uint16 burnRewardBps;
        uint256 liquidationNonce;
        uint256 mintNonce;
        uint256 minBurnAmount;
        bool active;
        uint256 deployedCollateral; // normalized collateral leg deployed in co-LP positions
        uint256 deployedWsxmr; // wsXMR leg deployed in co-LP positions (netted against debt)
        uint16 maxCoLPRangeBps;
        uint256 mintTimeoutBlocks;
        uint256 burnTimeoutBlocks;
        uint256 pendingMintCount; // Number of active READY mints — blocks withdrawals
        uint256 maxDebtWsxmr; // LP-quoted total obligation cap in wsXMR (0 = uncapped)
        uint256 interLPPayableTotal; // wsXMR-denominated settlement claims this vault owes other LPs
        uint256 interLPReceivableTotal; // wsXMR-denominated settlement claims owed to this vault
    }

    struct MintRequest {
        bytes32 requestId;
        address initiator;
        address recipient;
        address lpVault;
        uint256 xmrAmount;
        uint256 wsxmrAmount;
        uint256 feeAmount;
        bytes32 claimCommitment;
        bytes32 userPublicKey; // User's compressed Ed25519 public key for 2-of-2 address derivation
        uint256 timeout;
        uint256 griefingDeposit;
        uint256 normalizedDebtAmount;
        uint256 vaultMintNonce;
        bytes32 lpCommitment; // keccak256(Ed25519.scalarMultBase(lpSecret)) — set in provideLPKey
        bytes32 revealedSecret; // User's Ed25519 secret, stored after revealSecret() succeeds
        MintStatus status;
        uint256 lockedCollateral; // par-value key bond (normalized) locked at provideLPKey, repriced at setMintReady
        uint256 thresholdAtReady; // vault threshold snapshotted at setMintReady — par-settlement rate
    }

    struct BurnRequest {
        bytes32 requestId;
        address user;
        address lpVault;
        uint256 wsxmrAmount;
        uint256 xmrAmount;
        uint256 lockedCollateral;
        uint256 rewardCollateral;
        bytes32 secretHash;
        uint256 deadline;
        uint256 vaultLiquidationNonce;
        uint256 normalizedDebtAmount;
        BurnStatus status;
        address issuerVault; // issuer-of-record whose public obligation this burn settles
        bytes32 userClaimCommitment; // User's Ed25519 public point commitment for deriving Monero receive address
        bytes32 userPublicKey; // User's Ed25519 public spend key (compressed point) for shared address derivation
        bytes32 userViewKey; // User's Ed25519 public view key (compressed point) so user can scan the shared address
        uint256 thresholdAtRequest; // vault threshold locked at requestBurn — par-settlement rate
        bytes32 revealedSecret; // LP's revealed Ed25519 secret (set by revealBurnSecret/finalizeBurn); 0 = not revealed
    }

    struct PositionMetadata {
        address vaultOwner;
        address user;
        uint256 collateralOriginal; // normalized collateral leg contributed at open
        uint256 wsxmrOriginal;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint256 createdAt;
        bool oracleEligible;
        uint256 unbondingStart;
    }

    struct CoLPRequest {
        bytes32 requestId;
        address lpVault;
        address user;
        uint256 wsxmrAmount;
        uint256 deadline;
        uint256 tokenId;
        CoLPRequestStatus status;
        bool oracleEligible;
    }

    /// @notice Direct oracle-liquidity position. Both legs are user-owned external
    ///         capital (never vault collateral), full-range, protocol-mediated, and
    ///         subject to a time-delayed exit before receiving oracle-security credit.
    struct OracleLPPosition {
        address owner;
        uint128 liquidity;
        uint256 collateralOriginal; // raw collateral units originally supplied
        uint256 wsxmrOriginal;
        int24 tickLower;
        int24 tickUpper;
        uint256 createdAt;
        uint256 unbondingStart;
    }

    /// @notice A bonded kick on a vault. Lifecycle: GRACE → OPEN_DELAY → ACTIVE → ENDED.
    ///         Phase is derived from kickBlock — see _kickPhase().
    struct Kick {
        address kicker;
        uint256 bond; // normalized collateral escrowed by the hub
        uint256 kickBlock; // grace window start
        uint256 auctionEnd; // kickBlock + GRACE + OPEN_DELAY + DURATION
        uint256 offeredCollateral; // free collateral snapshotted at auction open (post in-flight settlement)
        bool auctionOpened; // grace→auction transition ran (in-flight settled, nonces bumped)
        bool active;
        OracleConfidence oracleConfidenceAtKick;
        uint256 liquidationThresholdAtKick;
        uint256 oracleSecurityForVaultAtKick;
        uint256 backingAtKick;
        uint256 obligationsAtKick;
        uint256 filledDebt; // cumulative wsXMR debt repaid by auction bids
    }

    /// @notice Inter-LP settlement obligation created when a servicing LP redeems
    ///         wsXMR whose issuer-of-record is another vault. The issuer's public
    ///         debt is reduced by the burn, but its total obligation is preserved
    ///         by this claim until settlement or collateral compensation.
    struct InterLPClaim {
        bytes32 claimId;
        address issuerVault;
        address claimantVault;
        uint256 wsxmrAmount;
        uint256 insuranceCollateral; // normalized collateral promised for this claim at creation
        uint256 deadline;
        bool settled;
        bool collateralClaimed;
    }

    /// @notice Endogenous market-risk snapshot derived from the wsXMR/collateral pool.
    /// @dev Prices are normalized collateral units per 1e8 wsXMR. The mint threshold
    ///      uses the highest multi-window price; the liquidation threshold uses the
    ///      lowest, creating a conservative asymmetry against manipulation.
    struct EndogenousRisk {
        bool active; // true only in MINT_ACTIVE/FULL_ACTIVE — market-priced minting may use the endogenous threshold
        bool liquidationActive; // true only in FULL_ACTIVE — endogenous liquidation triggering is permitted
        OracleConfidence confidence;
        uint256 shortPrice;
        uint256 mediumPrice;
        uint256 longPrice;
        uint256 mintThreshold;
        uint256 liquidationThreshold;
        uint256 harmonicLiquidity; // effective activation liquidity: min(window harmonic liquidities, current active liquidity)
        uint256 oracleSecuritySystem; // weaker-direction manipulation-cost proxy in normalized collateral units
        uint256 upwardOracleSecuritySystem; // cost proxy for pumping wsXMR — relevant to wrongful liquidation
        uint256 downwardOracleSecuritySystem; // cost proxy for dumping wsXMR — relevant to mint/risk suppression
        uint256 mintSecurityRequirement;
        uint256 fullSecurityRequirement;
        uint256 divergenceBps;
    }

    // ========== IMMUTABLES ==========

    address public immutable wsxmrToken;
    address public immutable deployer;
    address public immutable verifierProxy;

    /// @notice Deployment floor under Vault.thresholdSharesPerWsxmr — prevents
    ///         degenerate near-zero quotes enabling unbacked issuance. Per-chain
    ///         constant: it IS the protocol's price opinion (cbBTC ≠ QQQB ≠ SPY).
    ///         Set at construction; no on-chain update path. If it goes stale
    ///         (collateral crashes vs XMR), new mints pause until redeploy — the
    ///         auction still catches true insolvency regardless of its value.
    uint256 public immutable minThreshold;

    /// @notice Absolute minimum kick bond (normalized collateral) — spam floor.
    uint256 public immutable kickBondMin;

    // ========== STATE VARIABLES ==========

    // Facet addresses
    address public vaultFacet;
    address public mintFacet;
    address public burnFacet;
    address public liquidationAuctionFacet;
    address public coLPFacet;

    // Facet registry
    mapping(address => bool) public facets;

    // Router
    address public liquidityRouter;

    // Global state
    uint256 public globalTotalDebt;
    uint256 public globalDebtIndex;
    uint256 public globalBadDebt;
    uint256 public globalPendingBurnDebt;
    uint256 public totalPendingMints; // Mints in READY/SECRET_REVEALED — block withdrawals while counted
    uint256 internal _requestNonce;
    mapping(uint24 => bool) internal allowedPoolFeeTiers;

    // Request tracking
    mapping(address => bytes32[]) internal userMintRequests;
    mapping(address => bytes32[]) internal userBurnRequests;
    mapping(address => bytes32[]) internal vaultBurnRequests;
    mapping(address => bytes32[]) internal vaultMintRequests;

    // Core mappings
    mapping(address => Vault) internal _vaults;
    mapping(bytes32 => MintRequest) public mintRequests;
    mapping(bytes32 => BurnRequest) public burnRequests;

    // LP public keys for atomic swap coordination (separate to avoid struct bloat)
    mapping(bytes32 => bytes32) public lpPublicKeys; // requestId => LP's Ed25519 public spend key (for mints)
    mapping(bytes32 => bytes32) public lpPublicViewKeys; // requestId => LP's Ed25519 public view key (for mints)
    mapping(bytes32 => bytes32) public burnLpPublicKeys; // requestId => LP's Ed25519 public spend key (for burns)
    mapping(bytes32 => bytes32) public burnLpPublicViewKeys; // requestId => LP's Ed25519 public view key (for burns)

    // Vault list
    address[] public vaultList;
    uint256 internal activeVaultCount;
    mapping(address => uint256) internal vaultListIndex; // address => index in vaultList (O(1) removal)

    // Pending returns (RAW token units)
    mapping(address => mapping(address => uint256)) public pendingReturns;

    // Whitelisted minters (vault => user => whitelisted)
    mapping(address => mapping(address => bool)) internal whitelistedMinters;

    // Co-LP state
    mapping(uint256 => PositionMetadata) internal _positionMetadata;
    mapping(address => uint256[]) internal _vaultPositions;
    mapping(address => uint256[]) internal _userPositions;
    address public uniswapV3PositionManager;
    address public uniswapV3Pool;

    // Reentrancy guard
    uint256 internal _reentrancyStatus;
    uint256 internal constant _NOT_ENTERED = 1;
    uint256 internal constant _ENTERED = 2;

    // ========== COLLATERAL ASSET ==========
    // Set once pre-lock via wsXmrHub.setExternalAddresses (same lifecycle as
    // liquidityRouter). Storage — not constants — so the same bytecode deploys
    // to mainnet, testnet, and local forks with different external addresses.

    /// @notice The vault collateral ERC-20 itself (QQQB on BNB, cbBTC on Base,
    ///         SPY on Robinhood). Held naked by the hub — no share adapter.
    address public collateralToken;

    /// @notice 10^(18 - collateralDecimals) — converts raw token units to the
    ///         normalized 18-dec internal denomination. Captured in
    ///         setExternalAddresses. 0 = unset (treated as 1e18-scale).
    uint256 public collateralScale;

    // ========== KICK / AUCTION STATE ==========

    /// @notice Active kick per vault (one at a time).
    mapping(address => Kick) public vaultKicks;

    /// @notice Block at which the vault's last kick resolved — anchors
    ///         KICK_COOLDOWN_BLOCKS for the next kick/reauction.
    mapping(address => uint256) public vaultLastKickResolved;

    /// @notice Vault froze after an inconclusive (no-bid) auction. Mints,
    ///         burns, withdrawals and co-LP ops revert; only repayDebt,
    ///         depositCollateral, reauction and backstopVault are allowed.
    mapping(address => bool) public vaultFrozen;

    /// @notice Each vault gets exactly one reauction after a freeze.
    mapping(address => bool) public vaultReauctionUsed;

    /// @notice One-way switch that permanently disables every `onlyDeployer` action.
    /// @dev Defaults to false so a fresh deployment can be configured; the deploy
    ///      script calls `wsXmrHub.lockDeployer()` as its final setup step.
    ///      Once true, registerFacets / addSelectors / removeSelectors /
    ///      setLiquidityRouter can never be called again by anyone.
    bool public deployerOperationsLocked;

    /// @notice Marks a PROPOSED burn the LP abandoned via abandonProposedBurn.
    /// @dev The burn is CANCELLED and collateral released, but the user's wsXMR is
    ///      NOT restored — it stays claimable only via resolveDeclinedProposal, which
    ///      requires the user to reveal userSecret (emitted for the LP to sweep the
    ///      shared XMR). Cleared when the late claim executes.
    mapping(bytes32 => bool) public abandonedBurns;

    /// @notice 1-indexed position of each burn request in vaultBurnRequests[lpVault].
    /// @dev 0 = untracked (pre-upgrade entries). Enables O(1) swap-and-pop removal at
    ///      settlement so the array holds only active burns and liquidation loops stay bounded.
    mapping(bytes32 => uint256) internal burnRequestIndexPlusOne;

    // ========== INTER-LP CLEARING STATE ==========

    mapping(bytes32 => InterLPClaim) public interLPClaims;
    mapping(address => bytes32[]) internal issuerInterLPClaims;
    mapping(address => bytes32[]) internal claimantInterLPClaims;

    // ========== ENDOGENOUS MARKET RISK CONFIG ==========
    // Configured once by the deployer before lock. A zero pool or zero liquidity
    // requirement disables market-priced risk enforcement; the protocol then runs
    // in conservative static-floor/threshold fallback mode.

    /// @notice wsXMR/collateral V3 pool used as the endogenous price source.
    address public endogenousRiskPool;

    /// @notice Minimum effective pool liquidity required before the endogenous
    ///         market price may gate minting/liquidation. Effective liquidity is
    ///         the weakest time-weighted harmonic window capped by current active liquidity.
    uint256 public endogenousMinLiquidity;

    /// @notice Current liquidity units associated with open protocol co-LP positions.
    ///         Tracked for transparency and risk display; individual positions may be
    ///         out of range, so activation relies on the pool oracle's measured active
    ///         liquidity rather than this counter. The oracle intentionally counts co-LP
    ///         as part of total endogenous pool liquidity: co-LP is the
    ///         protocol's primary market-making mechanism, and the deployment accepts
    ///         its circularity rather than pretending it is independent liquidity.
    uint256 public protocolCoLPLiquidity;

    /// @notice Minimum directional oracle-security VALUE (normalized collateral units)
    ///         required for endogenous activation, alongside the raw liquidity-unit
    ///         readability floor. This is not a pool-balance depth floor: only
    ///         protocol-mediated direct oracle liquidity and discounted oracle-eligible
    ///         co-LP count, weighted by manipulation direction and circularity.
    ///         0 means there is no static security floor; debt-proportional
    ///         requirements still apply once debt exists.
    uint256 public endogenousMinDepthValue;

    /// @notice Per-vault total co-LP liquidity, tracked for transparency.
    mapping(address => uint256) public vaultCoLPLiquidity;

    /// @notice On-chain co-LP open requests escrowed by users for LP event-driven fulfillment.
    mapping(bytes32 => CoLPRequest) public coLPRequests;

    /// @notice Oracle-eligible direct full-range liquidity positions by NFT token id.
    mapping(uint256 => OracleLPPosition) public oracleLPPositions;

    /// @notice Aggregate liquidity of direct oracle positions not currently exiting.
    ///         Liquidity is conservatively removed from oracle credit as soon as
    ///         unbonding starts, even though it remains in the pool during the delay.
    uint256 public directOracleLiquidityTotal;

    /// @notice Oracle-eligible co-LP liquidity. Only full-range positions whose exit
    ///         is unbonding-delayed are counted, and only at heavily discounted weights.
    uint256 public coLPOracleLiquidityTotal;
    mapping(address => uint256) public coLPOracleLiquidityByVault;

    /// @notice wsXMR-denominated hard caps for static/bootstrap mode. Zero means
    ///         fallback minting is paused; configured pre-lock because stale static
    ///         thresholds must not become the production security model.
    uint256 public bootstrapGlobalDebtCap;
    uint256 public bootstrapVaultDebtCap;

    /// @notice Most recent healthy endogenous coverage evidence observed by a
    ///         state-changing operation. Used only as a conservative coverage floor
    ///         while fresh; it never enables new objective liquidation by itself.
    uint256 public lastGoodMintThreshold;
    uint256 public lastGoodLiquidationThreshold;
    uint256 public lastGoodObservedAt;

    /// @notice Oracle-security recovery checkpoints. Written only by mutating paths
    ///         or pokeOracleSecurity; the risk view consumes them read-only so a
    ///         momentary healthy read cannot immediately reactivate the oracle.
    uint256 public mintRecoveryStartedAt;
    uint256 public fullRecoveryStartedAt;
    uint256 public oracleSecuritySince;

    /// @notice wsXMR-denominated in-flight burns against each issuer-of-record.
    /// @dev Burns escrow wsXMR without reducing debt until settlement, so this
    ///      aggregate prevents multiple concurrent burns (including clearing
    ///      burns across different servicing LPs) from exceeding issuer debt.
    mapping(address => uint256) public issuerPendingBurnWsxmr;

    /// @notice Aggregate wsXMR reserved by LP-engaged pending mints. Counted as
    ///         system obligations for bootstrap caps and oracle-security scaling
    ///         before the minted debt becomes part of globalTotalDebt.
    uint256 public globalPendingMintWsxmr;

    // Mutable pre-lock oracle-security model parameters. They are initialized
    // to the beta defaults in the constructor and frozen when deployer powers
    // are locked. Keeping these configurable during beta avoids a redeploy for
    // parameter calibration while preserving immutable production parameters.
    uint256 internal ASSUMED_HONEST_DIRECT_BPS;
    uint256 internal DOL_WSXMR_WEIGHT_BPS;
    uint256 internal COLP_COLLATERAL_WEIGHT_BPS;
    uint256 internal COLP_WSXMR_WEIGHT_BPS;
    uint256 internal ORACLE_STRESS_RATIO_BPS;
    uint256 internal ORACLE_STRESS_SQRT_MINUS_ONE_BPS;
    uint256 internal MINT_SECURITY_MULTIPLE_BPS;
    uint256 internal FULL_SECURITY_MULTIPLE_BPS;
    uint256 internal VAULT_SECURITY_MULTIPLE_BPS;
    uint256 internal EXCESS_SECURITY_MULTIPLE_BPS;

    uint256[9] private __gap;

    // ========== CONSTRUCTOR ==========

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin) {
        wsxmrToken = _wsxmrToken;
        deployer = msg.sender;
        verifierProxy = _verifierProxy;
        minThreshold = _minThreshold;
        kickBondMin = _kickBondMin;
        globalDebtIndex = 1e18;
        _reentrancyStatus = _NOT_ENTERED;

        ASSUMED_HONEST_DIRECT_BPS = DEFAULT_ASSUMED_HONEST_DIRECT_BPS;
        DOL_WSXMR_WEIGHT_BPS = DEFAULT_DOL_WSXMR_WEIGHT_BPS;
        COLP_COLLATERAL_WEIGHT_BPS = DEFAULT_COLP_COLLATERAL_WEIGHT_BPS;
        COLP_WSXMR_WEIGHT_BPS = DEFAULT_COLP_WSXMR_WEIGHT_BPS;
        ORACLE_STRESS_RATIO_BPS = DEFAULT_ORACLE_STRESS_RATIO_BPS;
        ORACLE_STRESS_SQRT_MINUS_ONE_BPS = DEFAULT_ORACLE_STRESS_SQRT_MINUS_ONE_BPS;
        MINT_SECURITY_MULTIPLE_BPS = DEFAULT_MINT_SECURITY_MULTIPLE_BPS;
        FULL_SECURITY_MULTIPLE_BPS = DEFAULT_FULL_SECURITY_MULTIPLE_BPS;
        VAULT_SECURITY_MULTIPLE_BPS = DEFAULT_VAULT_SECURITY_MULTIPLE_BPS;
        EXCESS_SECURITY_MULTIPLE_BPS = DEFAULT_EXCESS_SECURITY_MULTIPLE_BPS;
    }

    // ========== INTERNAL HELPERS ==========

    /// @dev Internal helper to denormalize debt using the hub's live globalDebtIndex
    /// @notice H2: Must be internal so it reads from delegated (hub) storage, not an external facet's frozen storage
    function _denormalizeDebt(uint256 normalizedDebt) internal view returns (uint256) {
        return (normalizedDebt * globalDebtIndex) / 1e18;
    }

    /// @dev Normalization scale for the collateral token (10^(18 - decimals)).
    function _collateralScale() internal view returns (uint256) {
        return collateralScale == 0 ? 1 : collateralScale;
    }

    /// @dev Raw collateral token units → normalized 18-dec units.
    function _normFromRaw(uint256 raw) internal view returns (uint256) {
        return raw * _collateralScale();
    }

    /// @dev Normalized 18-dec units → raw collateral token units (floored).
    function _rawFromNorm(uint256 norm) internal view returns (uint256) {
        return norm / _collateralScale();
    }

    /// @dev Free (seizable / mint-eligible) collateral: total minus locked.
    ///      Key bonds and burn locks never count as free.
    function _freeCollateral(Vault memory v) internal pure returns (uint256) {
        return v.collateralShares > v.lockedCollateral ? v.collateralShares - v.lockedCollateral : 0;
    }

    /// @dev Par settlement amount: normalized collateral owed per wsXMR at the
    ///      given declared threshold (collateral-per-1e8-wsXMR).
    function _parCollateral(uint256 wsxmrAmount, uint256 threshold) internal pure returns (uint256) {
        return (wsxmrAmount * threshold) / WSXMR_DECIMALS;
    }

    /// @dev Normalized collateral the vault must hold against wsXMR debt at the
    ///      supplied effective coverage threshold.
    function _requiredCollateral(uint256 wsxmrDebt, uint256 threshold) internal pure returns (uint256) {
        return (wsxmrDebt * threshold) / WSXMR_DECIMALS;
    }

    /// @dev Total wsXMR-denominated obligations for coverage/capacity purposes:
    ///      outstanding public debt + reserved pending mints + inter-LP settlement payables.
    function _totalObligations(Vault memory v) internal view returns (uint256) {
        return _denormalizeDebt(v.normalizedDebt) + v.pendingDebt + v.interLPPayableTotal;
    }

    /// @dev Par-value lock for mint key bonds and the setMintReady par lock:
    ///      par collateral at the effective coverage threshold × MINT_LOCK_RATIO (110%).
    function _parLockFor(uint256 wsxmrAmount, uint256 threshold) internal pure returns (uint256) {
        return (_parCollateral(wsxmrAmount, threshold) * MINT_LOCK_RATIO) / RATIO_PRECISION;
    }

    /// @dev Current kick phase for a vault (only meaningful while kick.active).
    function _kickPhase(Kick memory k) internal view returns (KickPhase) {
        uint256 b = block.timestamp;
        if (b < k.kickBlock + KICK_GRACE_BLOCKS) return KickPhase.GRACE;
        if (b < k.kickBlock + KICK_GRACE_BLOCKS + AUCTION_OPEN_DELAY_BLOCKS) return KickPhase.OPEN_DELAY;
        if (b < k.auctionEnd) return KickPhase.ACTIVE;
        return KickPhase.ENDED;
    }

    // ========== ENDOGENOUS MARKET RISK HELPERS ==========

    /// @notice Read the endogenous wsXMR/collateral market-risk snapshot.
    /// @dev Inactive unless the configured pool has enough observation cardinality,
    ///      all three TWAP windows are available, and the weakest time-weighted
    ///      harmonic liquidity window — capped by current active liquidity — meets
    ///      the deployment floor. The pool price is never used to
    ///      seize collateral directly; it only gates risk creation and triggers auctions.
    function _endogenousRisk() internal view returns (EndogenousRisk memory r) {
        if (endogenousRiskPool == address(0) || endogenousMinLiquidity == 0) return r;
        if (collateralToken == address(0)) return r;

        uint16 cardinality;
        int24 spotTick;
        try IUniswapV3Pool(endogenousRiskPool).slot0() returns (
            uint160, int24 tick, uint16, uint16 observationCardinality, uint16, uint32, bool
        ) {
            cardinality = observationCardinality;
            spotTick = tick;
        } catch {
            return r;
        }
        if (cardinality < MIN_TWAP_CARDINALITY) return r;

        uint256 currentLiquidity;
        try IUniswapV3Pool(endogenousRiskPool).liquidity() returns (uint128 activeLiquidity) {
            currentLiquidity = uint256(activeLiquidity);
        } catch {
            return r;
        }
        if (currentLiquidity == 0) return r;

        (uint256 shortPrice, uint256 shortLiq) = _twapSample(TWAP_SHORT_WINDOW);
        (uint256 mediumPrice, uint256 mediumLiq) = _twapSample(TWAP_MEDIUM_WINDOW);
        (uint256 longPrice, uint256 longLiq) = _twapSample(TWAP_LONG_WINDOW);
        if (shortPrice == 0 || mediumPrice == 0 || longPrice == 0) return r;
        if (shortLiq == 0 || mediumLiq == 0 || longLiq == 0) return r;

        uint256 minLiquidity = shortLiq < mediumLiq ? shortLiq : mediumLiq;
        if (longLiq < minLiquidity) minLiquidity = longLiq;
        if (currentLiquidity < minLiquidity) minLiquidity = currentLiquidity;
        if (minLiquidity < endogenousMinLiquidity) return r;

        uint256 maxPrice = shortPrice > mediumPrice ? shortPrice : mediumPrice;
        if (longPrice > maxPrice) maxPrice = longPrice;
        uint256 minPrice = shortPrice < mediumPrice ? shortPrice : mediumPrice;
        if (longPrice < minPrice) minPrice = longPrice;
        uint256 medianPrice = _median3(shortPrice, mediumPrice, longPrice);

        r.shortPrice = shortPrice;
        r.mediumPrice = mediumPrice;
        r.longPrice = longPrice;
        r.harmonicLiquidity = minLiquidity;
        r.mintThreshold = (maxPrice * ENDOGENOUS_MINT_RATIO + RATIO_PRECISION - 1) / RATIO_PRECISION;
        r.liquidationThreshold = (minPrice * ENDOGENOUS_LIQUIDATION_RATIO) / RATIO_PRECISION;
        if (r.mintThreshold < minThreshold) r.mintThreshold = minThreshold;
        if (r.liquidationThreshold == 0) r.liquidationThreshold = 1;

        // Price-integrity breaker. A geometric long-window TWAP can be moved by
        // extreme short-lived ticks, so window disagreement or spot/TWAP stress is
        // itself evidence that new irreversible risk decisions must fail closed.
        r.divergenceBps = ((maxPrice - minPrice) * BPS_DENOMINATOR) / medianPrice;
        uint256 spotPrice = _quoteAtTick(spotTick, uint128(WSXMR_DECIMALS), wsxmrToken, collateralToken)
            * _collateralScale();
        uint256 spotDeviationBps = spotPrice > medianPrice
            ? ((spotPrice - medianPrice) * BPS_DENOMINATOR) / medianPrice
            : ((medianPrice - spotPrice) * BPS_DENOMINATOR) / medianPrice;
        if (r.divergenceBps > ORACLE_MAX_DIVERGENCE_BPS || spotDeviationBps > ORACLE_SPOT_MAX_DEVIATION_BPS) {
            r.confidence = OracleConfidence.DEGRADED;
            return r;
        }

        // Directional manipulation-cost proxy. Ordinary anonymous pool liquidity and
        // instant-exit/concentrated co-LP receive zero activation credit: their range,
        // persistence, and capital provenance are not independently provable. Direct
        // oracle liquidity is protocol-mediated, full-range, externally funded, and
        // time-delayed on exit. Co-LP backing remains economically useful, but it is
        // not treated as independent oracle security here.
        (uint256 effectiveCollateral, uint256 effectiveWsxmr) = _effectiveOracleSides(minPrice);
        uint256 upwardSecurity = (effectiveCollateral * ORACLE_STRESS_SQRT_MINUS_ONE_BPS) / BPS_DENOMINATOR;
        uint256 downwardSecurity = (effectiveWsxmr * ORACLE_STRESS_SQRT_MINUS_ONE_BPS) / BPS_DENOMINATOR;
        r.upwardOracleSecuritySystem = upwardSecurity;
        r.downwardOracleSecuritySystem = downwardSecurity;
        r.oracleSecuritySystem = upwardSecurity < downwardSecurity ? upwardSecurity : downwardSecurity;

        uint256 systemDebtValue = ((globalTotalDebt + globalPendingMintWsxmr) * medianPrice) / WSXMR_DECIMALS;
        uint256 debtMintRequirement = (systemDebtValue * MINT_SECURITY_MULTIPLE_BPS) / BPS_DENOMINATOR;
        uint256 debtFullRequirement = (systemDebtValue * FULL_SECURITY_MULTIPLE_BPS) / BPS_DENOMINATOR;
        r.mintSecurityRequirement = endogenousMinDepthValue > debtMintRequirement
            ? endogenousMinDepthValue
            : debtMintRequirement;
        r.fullSecurityRequirement = endogenousMinDepthValue > debtFullRequirement
            ? endogenousMinDepthValue
            : debtFullRequirement;

        bool mintSecurityPass = r.oracleSecuritySystem > 0 && r.oracleSecuritySystem >= r.mintSecurityRequirement;
        bool fullSecurityPass = r.oracleSecuritySystem > 0 && r.oracleSecuritySystem >= r.fullSecurityRequirement;
        bool mintRecoveryOld = mintRecoveryStartedAt != 0
            && block.timestamp >= mintRecoveryStartedAt + MINT_RECOVERY_SECONDS;
        bool fullRecoveryOld = fullRecoveryStartedAt != 0
            && block.timestamp >= fullRecoveryStartedAt + FULL_RECOVERY_SECONDS;
        bool securityMature = oracleSecuritySince != 0
            && block.timestamp >= oracleSecuritySince + FULL_MATURITY_SECONDS;
        // Security continuity alone is not enough: the pool itself must have
        // observations spanning beyond the longest TWAP window. This prevents a
        // freshly bootstrapped pool with manufactured security from reaching the
        // liquidation-enabled state merely because checkpoints were poked.
        bool poolMature = _poolObservationAge() >= FULL_MATURITY_SECONDS;

        if (fullSecurityPass && fullRecoveryOld && securityMature && poolMature) {
            r.confidence = OracleConfidence.FULL_ACTIVE;
            r.active = true;
            r.liquidationActive = true;
        } else if (mintSecurityPass && mintRecoveryOld) {
            r.confidence = OracleConfidence.MINT_ACTIVE;
            r.active = true;
        } else {
            r.confidence = OracleConfidence.BOOTSTRAP;
        }
    }

    /// @dev Median of three nonzero prices.
    function _median3(uint256 a, uint256 b, uint256 c) internal pure returns (uint256) {
        if (a > b) (a, b) = (b, a);
        if (b > c) (b, c) = (c, b);
        if (a > b) (a, b) = (b, a);
        return b;
    }

    /// @dev Age of the oldest currently referenced oracle observation. Used as a
    ///      conservative maturity proxy for FULL_ACTIVE; MINT_ACTIVE can occur once
    ///      all three TWAP reads are available, but liquidation triggering requires
    ///      additional pool age beyond the 24h window.
    function _poolObservationAge() internal view returns (uint256) {
        try IUniswapV3Pool(endogenousRiskPool).slot0() returns (
            uint160, int24, uint16 observationIndex, uint16 observationCardinality, uint16, uint32, bool
        ) {
            if (observationCardinality == 0) return 0;
            uint256 oldestIndex = (uint256(observationIndex) + 1) % uint256(observationCardinality);
            try IUniswapV3Pool(endogenousRiskPool).observations(oldestIndex) returns (
                uint32 blockTimestamp, int56, uint160, bool initialized
            ) {
                if (!initialized || blockTimestamp == 0) {
                    try IUniswapV3Pool(endogenousRiskPool).observations(0) returns (
                        uint32 firstTimestamp, int56, uint160, bool firstInitialized
                    ) {
                        if (!firstInitialized || firstTimestamp == 0 || firstTimestamp > block.timestamp) return 0;
                        return block.timestamp - uint256(firstTimestamp);
                    } catch {
                        return 0;
                    }
                }
                if (blockTimestamp > block.timestamp) return 0;
                return block.timestamp - uint256(blockTimestamp);
            } catch {
                return 0;
            }
        } catch {
            return 0;
        }
    }

    /// @dev Leg-specific effective oracle capital using total oracle-eligible co-LP.
    function _effectiveOracleSides(uint256 weakestPrice)
        internal
        view
        returns (uint256 effectiveCollateral, uint256 effectiveWsxmr)
    {
        return _effectiveOracleSidesWithCoLP(weakestPrice, coLPOracleLiquidityTotal);
    }

    /// @dev Leg-specific effective oracle capital for judging a particular vault.
    ///      The vault's own oracle-eligible co-LP is excluded: collateral already
    ///      backing that vault cannot independently validate the market judgment
    ///      against the same vault.
    function _effectiveOracleSidesForVault(uint256 weakestPrice, address lpVault)
        internal
        view
        returns (uint256 effectiveCollateral, uint256 effectiveWsxmr)
    {
        uint256 excluded = coLPOracleLiquidityByVault[lpVault];
        uint256 included = coLPOracleLiquidityTotal > excluded ? coLPOracleLiquidityTotal - excluded : 0;
        return _effectiveOracleSidesWithCoLP(weakestPrice, included);
    }

    /// @dev Weight direct and co-LP full-range liquidity legs separately. The direct
    ///      collateral leg is the least circular capital; direct wsXMR may be self-minted;
    ///      co-LP collateral is explicitly reused vault collateral and receives the
    ///      strongest discount; co-LP wsXMR is user/sybil controlled and also discounted.
    function _effectiveOracleSidesWithCoLP(uint256 weakestPrice, uint256 coLPLiquidity)
        internal
        view
        returns (uint256 effectiveCollateral, uint256 effectiveWsxmr)
    {
        if (weakestPrice == 0) return (0, 0);

        uint256 directEffectiveCollateral;
        uint256 directEffectiveWsxmr;
        if (directOracleLiquidityTotal != 0) {
            (uint256 collateralRaw, uint256 wsxmrAmount) =
                _fullRangeAmountsAtSpot(directOracleLiquidityTotal);
            uint256 directCollateral = _normFromRaw(collateralRaw);
            uint256 directWsxmr = (wsxmrAmount * weakestPrice) / WSXMR_DECIMALS;
            directEffectiveCollateral = (directCollateral * ASSUMED_HONEST_DIRECT_BPS) / BPS_DENOMINATOR;
            directEffectiveWsxmr = (directWsxmr * ASSUMED_HONEST_DIRECT_BPS * DOL_WSXMR_WEIGHT_BPS)
                / (BPS_DENOMINATOR * BPS_DENOMINATOR);
        }

        uint256 coLPEffectiveCollateral;
        uint256 coLPEffectiveWsxmr;
        if (coLPLiquidity != 0) {
            (uint256 collateralRaw, uint256 wsxmrAmount) = _fullRangeAmountsAtSpot(coLPLiquidity);
            uint256 coLPCollateral = _normFromRaw(collateralRaw);
            uint256 coLPWsxmr = (wsxmrAmount * weakestPrice) / WSXMR_DECIMALS;
            coLPEffectiveCollateral = (coLPCollateral * ASSUMED_HONEST_DIRECT_BPS * COLP_COLLATERAL_WEIGHT_BPS)
                / (BPS_DENOMINATOR * BPS_DENOMINATOR);
            coLPEffectiveWsxmr = (coLPWsxmr * ASSUMED_HONEST_DIRECT_BPS * COLP_WSXMR_WEIGHT_BPS)
                / (BPS_DENOMINATOR * BPS_DENOMINATOR);
        }

        // Co-LP is useful market-making capital but is not independent oracle security.
        // Cap it at COLP_MAX_SECURITY_SHARE_BPS of each total directional leg:
        //   coLP / (direct + coLP) <= share  =>  coLP <= direct * share/(1-share).
        // In particular, circular co-LP alone cannot activate the endogenous oracle.
        uint256 complementary = BPS_DENOMINATOR - COLP_MAX_SECURITY_SHARE_BPS;
        uint256 maxCoLPCollateral = (directEffectiveCollateral * COLP_MAX_SECURITY_SHARE_BPS) / complementary;
        uint256 maxCoLPWsxmr = (directEffectiveWsxmr * COLP_MAX_SECURITY_SHARE_BPS) / complementary;
        if (coLPEffectiveCollateral > maxCoLPCollateral) coLPEffectiveCollateral = maxCoLPCollateral;
        if (coLPEffectiveWsxmr > maxCoLPWsxmr) coLPEffectiveWsxmr = maxCoLPWsxmr;

        effectiveCollateral = directEffectiveCollateral + coLPEffectiveCollateral;
        effectiveWsxmr = directEffectiveWsxmr + coLPEffectiveWsxmr;
    }

    /// @dev Track oracle-eligible co-LP liquidity.
    function _addCoLPOracleLiquidity(address lpVault, uint128 liquidity) internal {
        coLPOracleLiquidityTotal += uint256(liquidity);
        coLPOracleLiquidityByVault[lpVault] += uint256(liquidity);
    }

    /// @dev Remove oracle credit for a co-LP position. Called when unbonding starts
    ///      (conservatively before exit) and when a still-counted position is drained.
    function _removeCoLPOracleLiquidity(address lpVault, uint128 liquidity) internal {
        uint256 amount = uint256(liquidity);
        coLPOracleLiquidityTotal = coLPOracleLiquidityTotal > amount ? coLPOracleLiquidityTotal - amount : 0;
        uint256 tracked = coLPOracleLiquidityByVault[lpVault];
        coLPOracleLiquidityByVault[lpVault] = tracked > amount ? tracked - amount : 0;
    }

    /// @dev Token amounts represented by aggregate full-range liquidity at current spot.
    function _fullRangeAmountsAtSpot(uint256 liquidityAmount)
        internal
        view
        returns (uint256 collateralAmount, uint256 wsxmrAmount)
    {
        try IUniswapV3Pool(endogenousRiskPool).slot0() returns (
            uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint32, bool
        ) {
            int24 spacing;
            try IUniswapV3Pool(endogenousRiskPool).tickSpacing() returns (int24 ts) {
                spacing = ts;
            } catch {
                return (0, 0);
            }
            if (spacing == 0) return (0, 0);
            int24 tickLower = (int24(-887272) / spacing) * spacing;
            int24 tickUpper = (int24(887272) / spacing) * spacing;
            return _amountsForLiquidityRange(liquidityAmount, tickLower, tickUpper, sqrtPriceX96);
        } catch {
            return (0, 0);
        }
    }

    /// @dev Standard V3 amount math for aggregate liquidity in a fixed tick range.
    function _amountsForLiquidityRange(
        uint256 liquidityAmount,
        int24 tickLower,
        int24 tickUpper,
        uint160 sqrtPriceX96
    ) internal view returns (uint256 collateralAmount, uint256 wsxmrAmount) {
        uint160 sqrtLower = TickMath.getSqrtRatioAtTick(tickLower);
        uint160 sqrtUpper = TickMath.getSqrtRatioAtTick(tickUpper);
        uint160 sqrtPrice = sqrtPriceX96;
        if (sqrtPrice < sqrtLower) sqrtPrice = sqrtLower;
        if (sqrtPrice > sqrtUpper) sqrtPrice = sqrtUpper;

        uint256 diff0 = sqrtUpper > sqrtPrice ? sqrtUpper - sqrtPrice : 0;
        uint256 diff1 = sqrtPrice > sqrtLower ? sqrtPrice - sqrtLower : 0;
        uint256 amount0;
        uint256 amount1;
        if (diff0 > 0) {
            uint256 upperShare = FullMath.mulDiv(liquidityAmount, diff0, sqrtUpper);
            amount0 = FullMath.mulDiv(upperShare, uint256(1) << 96, sqrtPrice);
        }
        if (diff1 > 0) {
            amount1 = FullMath.mulDiv(liquidityAmount, diff1, uint256(1) << 96);
        }
        (collateralAmount, wsxmrAmount) = collateralToken < wsxmrToken ? (amount0, amount1) : (amount1, amount0);
    }

    /// @dev Arithmetic-mean-tick TWAP sample plus harmonic mean liquidity over `window`.
    ///      Price is normalized collateral units per 1e8 wsXMR. Returns zeros on any
    ///      observation failure so callers fail closed into static fallback mode.
    function _twapSample(uint32 window) internal view returns (uint256 price, uint256 liquidity) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = window;

        try IUniswapV3Pool(endogenousRiskPool).observe(secondsAgos) returns (
            int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s
        ) {
            int56 delta = tickCumulatives[1] - tickCumulatives[0];
            int56 signedWindow = int56(uint56(window));
            int24 tick = int24(delta / signedWindow);
            if (delta < 0 && delta % signedWindow != 0) tick--;

            uint256 rawQuote = _quoteAtTick(tick, uint128(WSXMR_DECIMALS), wsxmrToken, collateralToken);
            price = rawQuote * _collateralScale();

            uint256 liquidityDelta =
                uint256(secondsPerLiquidityCumulativeX128s[1] - secondsPerLiquidityCumulativeX128s[0]);
            if (liquidityDelta != 0) {
                liquidity = (uint256(window) << 128) / liquidityDelta;
            }
        } catch {
            return (0, 0);
        }
    }

    /// @dev Port of Uniswap OracleLibrary.getQuoteAtTick — returns raw quote units
    ///      for `baseAmount` raw base units, independent of pool token ordering.
    function _quoteAtTick(int24 tick, uint128 baseAmount, address baseToken, address quoteToken)
        internal
        pure
        returns (uint256 quoteAmount)
    {
        uint160 sqrtRatioX96 = TickMath.getSqrtRatioAtTick(tick);
        if (sqrtRatioX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtRatioX96) * sqrtRatioX96;
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX192, baseAmount, 1 << 192)
                : FullMath.mulDiv(1 << 192, baseAmount, ratioX192);
        } else {
            uint256 ratioX128 = FullMath.mulDiv(sqrtRatioX96, sqrtRatioX96, 1 << 64);
            quoteAmount = baseToken < quoteToken
                ? FullMath.mulDiv(ratioX128, baseAmount, 1 << 128)
                : FullMath.mulDiv(1 << 128, baseAmount, ratioX128);
        }
    }

    /// @dev Track a newly opened co-LP position for oracle-risk transparency and
    ///      enforce the per-vault concentration cap. A single vault's co-LP liquidity
    ///      may not exceed COLP_VAULT_SHARE_CAP_BPS of the activation floor, so the
    ///      depth the oracle trusts must come from multiple collateralized vaults.
    ///      Sybil-able across vaults, but each additional vault costs real collateral
    ///      at coverage ratios — the cap converts depth manipulation into a
    ///      capital-requirement problem.
    function _addProtocolCoLPLiquidity(address lpVault, uint128 liquidity, bool oracleEligible) internal {
        if (oracleEligible && endogenousMinLiquidity != 0) {
            uint256 cap = (endogenousMinLiquidity * COLP_VAULT_SHARE_CAP_BPS) / BPS_DENOMINATOR;
            if (coLPOracleLiquidityByVault[lpVault] + uint256(liquidity) > cap) revert CoLPConcentrationCap();
        }
        protocolCoLPLiquidity += uint256(liquidity);
        vaultCoLPLiquidity[lpVault] += uint256(liquidity);
    }

    /// @dev Remove a drained co-LP position from current tracked liquidity.
    function _removeProtocolCoLPLiquidity(address lpVault, uint128 liquidity) internal {
        uint256 amount = uint256(liquidity);
        protocolCoLPLiquidity = protocolCoLPLiquidity > amount ? protocolCoLPLiquidity - amount : 0;
        uint256 tracked = vaultCoLPLiquidity[lpVault];
        vaultCoLPLiquidity[lpVault] = tracked > amount ? tracked - amount : 0;
    }

    /// @dev Collateral coverage threshold used for new risk and ongoing coverage.
    ///      LP quotes remain a floor for their own terms, but when the endogenous
    ///      market engine is active they cannot quote below the market-priced
    ///      mint requirement. Existing request snapshots preserve their original terms.
    function _coverageThreshold(Vault memory v) internal view returns (uint256) {
        uint256 threshold = v.thresholdSharesPerWsxmr;
        EndogenousRisk memory risk = _endogenousRisk();
        if (risk.active && risk.mintThreshold > threshold) return risk.mintThreshold;
        if (
            !risk.active && lastGoodObservedAt != 0 && block.timestamp <= lastGoodObservedAt + LAST_GOOD_TTL_SECONDS
                && lastGoodMintThreshold > threshold
        ) {
            // Oracle griefing/divergence must not erase recent solvency evidence and
            // resurrect a stale static floor. This is a conservative coverage floor
            // only — it does not make fallback liquidation objective.
            return lastGoodMintThreshold;
        }
        return threshold;
    }

    /// @dev Current oracle-security candidate tests, independent of stored recovery
    ///      checkpoints. A nonzero long price proves the readability/integrity path
    ///      reached security measurement; divergence early-returns before that point.
    function _oracleSecurityCandidates(EndogenousRisk memory r)
        internal
        pure
        returns (bool mintCandidate, bool fullCandidate)
    {
        bool readable = r.shortPrice != 0 && r.mediumPrice != 0 && r.longPrice != 0;
        mintCandidate = readable && r.oracleSecuritySystem > 0 && r.oracleSecuritySystem >= r.mintSecurityRequirement;
        fullCandidate = readable && r.oracleSecuritySystem > 0 && r.oracleSecuritySystem >= r.fullSecurityRequirement;
    }

    /// @dev Update oracle-security continuity/recovery checkpoints. Called by
    ///      mutating liquidity/debt/configuration paths and by the permissionless
    ///      poke. If a candidate condition is lost, its recovery clock resets;
    ///      while it remains true the original start timestamp is preserved.
    function _updateOracleSecurityCheckpoints() internal {
        EndogenousRisk memory risk = _endogenousRisk();
        (bool mintCandidate, bool fullCandidate) = _oracleSecurityCandidates(risk);

        if (mintCandidate) {
            if (mintRecoveryStartedAt == 0) mintRecoveryStartedAt = block.timestamp;
        } else {
            mintRecoveryStartedAt = 0;
        }

        if (fullCandidate) {
            if (fullRecoveryStartedAt == 0) fullRecoveryStartedAt = block.timestamp;
        } else {
            fullRecoveryStartedAt = 0;
        }

        // Maturity tracks continuity of the static minimum security base even if
        // debt-dependent FULL strength is temporarily insufficient. With a zero
        // configured static floor, any positive measured security is the base.
        bool securityContinuous = risk.oracleSecuritySystem > 0 && risk.oracleSecuritySystem >= endogenousMinDepthValue;
        if (securityContinuous) {
            if (oracleSecuritySince == 0) oracleSecuritySince = block.timestamp;
        } else {
            oracleSecuritySince = 0;
        }
    }

    /// @dev Snapshot healthy endogenous thresholds from mutating operation entry points.
    ///      View functions cannot update this evidence because diamond-routed views must
    ///      remain usable under staticcall. Any active mint/co-LP/liquidation operation
    ///      refreshes it; absence of a snapshot simply means no last-good credit.
    function _snapshotLastGoodRisk() internal {
        _updateOracleSecurityCheckpoints();
        EndogenousRisk memory risk = _endogenousRisk();
        if (!risk.active) return;
        lastGoodMintThreshold = risk.mintThreshold;
        lastGoodLiquidationThreshold = risk.liquidationThreshold;
        lastGoodObservedAt = block.timestamp;
    }

    /// @dev Market-priced liquidation coverage test using conservative forced-unwind
    ///      co-LP backing. Original `deployedCollateral` face value is deliberately
    ///      not counted: unwind proceeds are split 50/50 in both assets and their
    ///      composition changes with price. Only a bounded lower bound on collateral
    ///      recovered plus exact debt cancellation from the vault's wsXMR share counts.
    function _marketLiquidationCoverageOk(Vault memory v, uint256 wsxmrObligations, uint256 liquidationThreshold)
        internal
        view
        returns (bool)
    {
        uint256 backing = _freeCollateral(v) + _conservativeCoLPBackingCredit(v, wsxmrObligations, liquidationThreshold);
        return backing >= _requiredCollateral(wsxmrObligations, liquidationThreshold);
    }

    /// @notice Conservative lower bound on coverage recoverable from a vault's co-LP positions.
    /// @dev Evaluates aggregate forced-unwind coverage at spot, weakest/strongest TWAP,
    ///      ±50%/±100% spot stress prices, and the coverage-threshold price. The debt-burn
    ///      cap is applied to aggregate scenario output rather than independently minimizing
    ///      token legs (which would be excessively zero-biased). Positions beyond
    ///      MAX_COLP_POSITIONS_PER_VAULT contribute zero credit, bounding gas.
    function _conservativeCoLPBackingCredit(Vault memory v, uint256, uint256 threshold)
        internal
        view
        returns (uint256)
    {
        uint256[] storage tokenIds = _vaultPositions[v.lpAddress];
        if (tokenIds.length == 0) return 0;
        if (tokenIds.length > MAX_COLP_POSITIONS_PER_VAULT) return 0;

        uint160 spotSqrt = _poolSpotSqrtPriceX96();
        if (spotSqrt == 0) return 0;

        uint160[6] memory scenarios;
        scenarios[0] = spotSqrt;
        scenarios[1] = uint160((uint256(spotSqrt) * 70710678) / 100000000); // sqrt(0.5): half price
        uint256 doubleSqrt = FullMath.mulDiv(uint256(spotSqrt), 141421356, 100000000); // sqrt(2): double price
        scenarios[2] = doubleSqrt > type(uint160).max ? type(uint160).max : uint160(doubleSqrt);
        scenarios[3] = _priceToSqrtRatioX96(threshold); // interior minimum candidate at q = T

        EndogenousRisk memory risk = _endogenousRisk();
        if (risk.active || risk.confidence == OracleConfidence.DEGRADED) {
            scenarios[4] = _priceToSqrtRatioX96(risk.shortPrice < risk.mediumPrice
                ? (risk.shortPrice < risk.longPrice ? risk.shortPrice : risk.longPrice)
                : (risk.mediumPrice < risk.longPrice ? risk.mediumPrice : risk.longPrice));
            scenarios[5] = _priceToSqrtRatioX96(risk.shortPrice > risk.mediumPrice
                ? (risk.shortPrice > risk.longPrice ? risk.shortPrice : risk.longPrice)
                : (risk.mediumPrice > risk.longPrice ? risk.mediumPrice : risk.longPrice));
        }

        // Evaluate aggregate position composition per scenario, then apply the aggregate
        // debt-burn cap. This is economically important: independent per-token minima
        // would often collapse to zero for positions that fully convert at opposite
        // extremes, even though every actual unwind price yields value in one asset.
        // For a constant-product position, coverage is monotone on either side of the
        // debt-saturation point and has its interior minimum candidate at q = T; the
        // endpoint stress scenarios plus q = T therefore bound the relevant cases.
        uint256 minCredit = type(uint256).max;
        bool initialized;
        for (uint256 j = 0; j < scenarios.length; j++) {
            if (scenarios[j] == 0) continue;
            uint256 collateralRaw;
            uint256 wsxmrTotal;
            for (uint256 i = 0; i < tokenIds.length; i++) {
                PositionMetadata storage meta = _positionMetadata[tokenIds[i]];
                if (meta.vaultOwner == address(0) || meta.liquidity == 0) continue;
                (uint256 collOut, uint256 wsxmrOut) = _positionAmountsAtSqrtPrice(meta, scenarios[j]);
                collateralRaw += collOut;
                wsxmrTotal += wsxmrOut;
            }

            uint256 vaultCollateral = _normFromRaw(collateralRaw) / 2;
            uint256 vaultWsxmr = wsxmrTotal / 2;
            uint256 actualDebt = _denormalizeDebt(v.normalizedDebt);
            uint256 burnableDebt = vaultWsxmr > actualDebt ? actualDebt : vaultWsxmr;
            uint256 scenarioCredit = vaultCollateral + (threshold * burnableDebt) / 1e8;
            if (scenarioCredit < minCredit) minCredit = scenarioCredit;
            initialized = true;
        }
        if (!initialized) return 0;

        uint256 credit = minCredit;
        // The vault owns half of BOTH output assets. Its wsXMR half can cancel debt exactly
        // 1:1, reducing collateral requirement by `threshold` per 1e8 wsXMR burned.
        return (credit * COLP_BACKING_CREDIT_BPS) / BPS_DENOMINATOR;
    }

    /// @dev Current pool sqrt price for backing simulation. Prefer the configured risk pool;
    ///      fall back to the router pool when the endogenous oracle has not been configured.
    function _poolSpotSqrtPriceX96() internal view returns (uint160 sqrtPriceX96) {
        address pool = endogenousRiskPool;
        if (pool == address(0) && liquidityRouter != address(0)) {
            (bool ok, bytes memory data) = liquidityRouter.staticcall(abi.encodeWithSignature("pool()"));
            if (ok && data.length >= 32) pool = abi.decode(data, (address));
        }
        if (pool == address(0)) return 0;
        try IUniswapV3Pool(pool).slot0() returns (
            uint160 sqrtPrice, int24, uint16, uint16, uint16, uint32, bool
        ) {
            return sqrtPrice;
        } catch {
            return 0;
        }
    }

    /// @dev Convert the oracle quote price (normalized collateral units per 1e8 wsXMR)
    ///      back into pool sqrtPriceX96 while respecting token ordering and decimals.
    function _priceToSqrtRatioX96(uint256 normalizedPrice) internal view returns (uint160) {
        if (normalizedPrice == 0) return 0;
        uint256 rawQuote = normalizedPrice / _collateralScale();
        if (rawQuote == 0) return 0;
        uint256 ratioX192;
        if (wsxmrToken < collateralToken) {
            ratioX192 = FullMath.mulDiv(rawQuote, uint256(1) << 192, WSXMR_DECIMALS);
        } else {
            ratioX192 = FullMath.mulDiv(uint256(WSXMR_DECIMALS), uint256(1) << 192, rawQuote);
        }
        uint256 sqrtRatio = _sqrt(ratioX192);
        if (sqrtRatio > type(uint160).max) return type(uint160).max;
        return uint160(sqrtRatio);
    }

    /// @dev Exact V3 token amounts for stored position metadata at an arbitrary sqrt price.
    function _positionAmountsAtSqrtPrice(PositionMetadata storage meta, uint160 sqrtPriceX96)
        internal
        view
        returns (uint256 collateralAmount, uint256 wsxmrAmount)
    {
        if (meta.liquidity == 0) return (0, 0);
        uint160 sqrtLower = TickMath.getSqrtRatioAtTick(meta.tickLower);
        uint160 sqrtUpper = TickMath.getSqrtRatioAtTick(meta.tickUpper);
        uint160 sqrtPrice = sqrtPriceX96;
        if (sqrtPrice < sqrtLower) sqrtPrice = sqrtLower;
        if (sqrtPrice > sqrtUpper) sqrtPrice = sqrtUpper;

        uint256 diff0 = sqrtUpper > sqrtPrice ? sqrtUpper - sqrtPrice : 0;
        uint256 diff1 = sqrtPrice > sqrtLower ? sqrtPrice - sqrtLower : 0;
        uint256 upperShare = FullMath.mulDiv(uint256(meta.liquidity), diff0, sqrtUpper);
        uint256 amount0 = FullMath.mulDiv(upperShare, uint256(1) << 96, sqrtPrice);
        uint256 amount1 = FullMath.mulDiv(uint256(meta.liquidity), diff1, uint256(1) << 96);
        (collateralAmount, wsxmrAmount) = collateralToken < wsxmrToken ? (amount0, amount1) : (amount1, amount0);
    }

    /// @dev Integer square root, rounding down.
    function _sqrt(uint256 x) internal pure returns (uint256) {
        if (x == 0) return 0;
        uint256 z = (x + 1) / 2;
        uint256 y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
        return y;
    }

    /// @dev Reserve/release aggregate pending-mint obligations. Saturating release
    ///      keeps legacy/liquidation-inconsistent states from bricking terminal paths.
    function _reservePendingMintWsxmr(uint256 amount) internal {
        globalPendingMintWsxmr += amount;
    }

    function _releasePendingMintWsxmr(uint256 amount) internal {
        globalPendingMintWsxmr = globalPendingMintWsxmr > amount ? globalPendingMintWsxmr - amount : 0;
    }

    /// @dev Burns wsXMR held by the hub against a vault's debt, capped at the
    ///      outstanding denormalized debt. Returns the amount actually burned.
    ///      Used when a vault's share of co-LP unwind proceeds comes back in
    ///      wsXMR — debt cancellation is exact 1:1 and requires no price.
    function _burnWsxmrAgainstDebt(Vault storage v, uint256 wsxmrAmount) internal returns (uint256 burned) {
        if (wsxmrAmount == 0) return 0;
        uint256 debt = _denormalizeDebt(v.normalizedDebt);
        uint256 burnAmt = wsxmrAmount > debt ? debt : wsxmrAmount;
        if (burnAmt == 0) return 0;

        uint256 normalizedBurn = (burnAmt * 1e18) / globalDebtIndex;
        if (normalizedBurn == 0) return 0;
        if (normalizedBurn > v.normalizedDebt) normalizedBurn = v.normalizedDebt;

        v.normalizedDebt -= normalizedBurn;
        burned = _denormalizeDebt(normalizedBurn);
        if (burned > burnAmt) burned = burnAmt;
        globalTotalDebt = globalTotalDebt >= burned ? globalTotalDebt - burned : 0;
        IwsXmrHub(address(this)).burnTokens(address(this), burned);
    }

    /// @dev Distribute co-LP position proceeds 50/50 in BOTH tokens between the
    ///      vault and the user.
    ///
    ///      Why fixed pro-rata shares: a V3 position's token composition shifts
    ///      with price. If collateral always went to the vault and wsXMR always
    ///      to the user, then after a price crash (position → all wsXMR) the user
    ///      could unilaterally unwind and keep collateral the vault deposited —
    ///      and vice versa after a pump. Whichever party the move favours calls
    ///      unwind first and steals the other's capital. Splitting both tokens
    ///      at a constant share makes unwind timing neutral: neither party can
    ///      profit from the composition shift, and impermanent loss is shared
    ///      symmetrically — which is what co-liquidity-provision means.
    ///
    ///      The vault's collateral share returns to collateralShares; its wsXMR
    ///      share is burned against vault debt (excess → pendingReturns). The
    ///      user's shares of both tokens go to pendingReturns.
    function _distributeCoLPProceeds(Vault storage vault, address user, uint256 collOut, uint256 wsxmrOut) internal {
        if (collOut > 0) {
            uint256 vaultCollRaw = collOut / 2;
            uint256 userCollRaw = collOut - vaultCollRaw;
            if (vaultCollRaw > 0) {
                vault.collateralShares += _normFromRaw(vaultCollRaw);
            }
            if (userCollRaw > 0) {
                pendingReturns[user][collateralToken] += userCollRaw;
                emit ReturnQueued(user, collateralToken, userCollRaw);
            }
        }

        if (wsxmrOut > 0) {
            uint256 vaultWsxmr = wsxmrOut / 2;
            uint256 userWsxmr = wsxmrOut - vaultWsxmr;
            if (userWsxmr > 0) {
                pendingReturns[user][wsxmrToken] += userWsxmr;
                emit ReturnQueued(user, wsxmrToken, userWsxmr);
            }
            if (vaultWsxmr > 0) {
                uint256 burned = _burnWsxmrAgainstDebt(vault, vaultWsxmr);
                uint256 excess = vaultWsxmr - burned;
                if (excess > 0) {
                    pendingReturns[vault.lpAddress][wsxmrToken] += excess;
                    emit ReturnQueued(vault.lpAddress, wsxmrToken, excess);
                }
            }
        }
    }

    /// @dev Clear the global and per-issuer in-flight burn totals for a terminal
    ///      burn transition. Saturating guards keep legacy/inconsistent states from
    ///      bricking settlement, while new requests are strictly bounded at creation.
    function _clearPendingBurnAccounting(BurnRequest storage request) internal {
        if (globalPendingBurnDebt < request.wsxmrAmount) globalPendingBurnDebt = 0;
        else globalPendingBurnDebt -= request.wsxmrAmount;

        address issuerAddr = request.issuerVault == address(0) ? request.lpVault : request.issuerVault;
        uint256 pending = issuerPendingBurnWsxmr[issuerAddr];
        issuerPendingBurnWsxmr[issuerAddr] = pending < request.wsxmrAmount ? 0 : pending - request.wsxmrAmount;
    }

    /// @dev Reduce the issuer-of-record's debt after a burn settles and, for a
    ///      clearing burn, preserve the obligation as an inter-LP claim.
    function _recordIssuerDebtReduction(BurnRequest storage request) internal {
        address issuerAddr = request.issuerVault == address(0) ? request.lpVault : request.issuerVault;
        Vault storage issuer = _vaults[issuerAddr];
        uint256 normalizedBurnAmount = (request.wsxmrAmount * 1e18 + globalDebtIndex - 1) / globalDebtIndex;
        if (normalizedBurnAmount > issuer.normalizedDebt) {
            normalizedBurnAmount = issuer.normalizedDebt;
        }
        issuer.normalizedDebt -= normalizedBurnAmount;
        uint256 reducedDebt = _denormalizeDebt(normalizedBurnAmount);
        globalTotalDebt = globalTotalDebt >= reducedDebt ? globalTotalDebt - reducedDebt : 0;

        if (issuerAddr == request.lpVault || reducedDebt == 0) return;

        issuer.interLPPayableTotal += reducedDebt;
        Vault storage claimant = _vaults[request.lpVault];
        claimant.interLPReceivableTotal += reducedDebt;

        bytes32 claimId =
            keccak256(abi.encodePacked(request.requestId, issuerAddr, request.lpVault, ++_requestNonce));
        interLPClaims[claimId] = InterLPClaim({
            claimId: claimId,
            issuerVault: issuerAddr,
            claimantVault: request.lpVault,
            wsxmrAmount: reducedDebt,
            insuranceCollateral: _parCollateral(reducedDebt, issuer.thresholdSharesPerWsxmr),
            deadline: block.timestamp + INTER_LP_SETTLEMENT_BLOCKS,
            settled: false,
            collateralClaimed: false
        });
        issuerInterLPClaims[issuerAddr].push(claimId);
        claimantInterLPClaims[request.lpVault].push(claimId);
        emit InterLPClaimCreated(claimId, issuerAddr, request.lpVault, reducedDebt, request.requestId);
    }

    function _removeVaultBurnRequest(address lpVault, bytes32 requestId) internal {
        bytes32[] storage vaultBurns = vaultBurnRequests[lpVault];
        uint256 idxPlusOne = burnRequestIndexPlusOne[requestId];
        uint256 idx;
        bool found = false;

        if (idxPlusOne > 0) {
            idx = idxPlusOne - 1;
            // Defensive: verify the slot actually holds this request
            if (idx < vaultBurns.length && vaultBurns[idx] == requestId) {
                found = true;
            }
        }
        if (!found) {
            // Linear scan fallback — legacy entries or a stale index
            for (uint256 i = 0; i < vaultBurns.length; i++) {
                if (vaultBurns[i] == requestId) {
                    idx = i;
                    found = true;
                    break;
                }
            }
            if (!found) return;
        }

        uint256 lastIdx = vaultBurns.length - 1;
        if (idx != lastIdx) {
            bytes32 swapped = vaultBurns[lastIdx];
            vaultBurns[idx] = swapped;
            burnRequestIndexPlusOne[swapped] = idx + 1;
        }
        vaultBurns.pop();
        delete burnRequestIndexPlusOne[requestId];
    }
}
