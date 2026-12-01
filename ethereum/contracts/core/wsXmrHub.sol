// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "./wsXmrStorage.sol";
import {IwsXmrHub} from "../interfaces/core/IwsXmrHub.sol";
import {IwsXMR} from "../interfaces/core/IwsXMR.sol";
import {IErrors} from "../interfaces/IErrors.sol";

/**
 * @title wsXmrHub
 * @notice Central coordinator and state owner for the wsXMR system
 * @dev Holds all state, delegates logic to facets, controls token operations
 *
 * Third-party-oracle-free: no external price-feed operator. Collateral is the
 * raw ERC-20 held by the hub, tracked in normalized 18-dec units. Vault quotes
 * remain static floor/settlement terms, while the endogenous wsXMR/collateral
 * pool can gate minting and liquidation triggers. Collateral execution happens
 * at market-discovered auction clearing prices — never directly at oracle prices.
 *
 * Architecture:
 * - Hub owns all state (inherits from wsXmrStorage)
 * - Hub controls wsXMR token mint/burn
 * - Hub holds all collateral assets
 * - Facets contain logic only, access state through Hub
 * - Only registered facets can modify state
 */
contract wsXmrHub is wsXmrStorage, IwsXmrHub {
    using SafeERC20 for IERC20;

    // ========== STORAGE ==========

    /// @notice Diamond selector dispatch table: function selector => facet address
    mapping(bytes4 => address) private _selectorToFacet;

    // ========== EVENTS ==========

    /// @notice Emitted once when the deployment's collateral asset is wired.
    event ExternalAddressesSet(address collateralToken, uint256 collateralScale);
    event EndogenousRiskConfigSet(address pool, uint256 minLiquidity);
    event EndogenousMinDepthValueSet(uint256 minDepthValue);
    event BootstrapDebtCapsSet(uint256 globalDebtCap, uint256 vaultDebtCap);
    event OracleSecurityModelSet(
        uint256 assumedHonestDirectBps,
        uint256 dolWsxmrWeightBps,
        uint256 coLPCollateralWeightBps,
        uint256 coLPWsxmrWeightBps,
        uint256 oracleStressRatioBps,
        uint256 oracleStressSqrtMinusOneBps,
        uint256 mintSecurityMultipleBps,
        uint256 fullSecurityMultipleBps,
        uint256 vaultSecurityMultipleBps,
        uint256 excessSecurityMultipleBps
    );

    // ========== MODIFIERS ==========

    modifier onlyFacet() {
        if (!facets[msg.sender]) revert Unauthorized();
        _;
    }

    modifier onlyDelegateCall() {
        // C1: Origin check defeats reentrancy bypass. Legitimate calls always come from the hub calling itself.
        // No contract can spoof msg.sender as the hub, and registered facets already control hub state when
        // delegatecalled, so the hub self-call provenance check is sufficient. Avoiding TSTORE also keeps
        // diamond-routed view functions usable under eth_call/staticcall (EIP-1153 forbids TSTORE there).
        if (msg.sender != address(this)) revert Unauthorized();
        _;
    }

    modifier onlyDeployer() {
        if (msg.sender != deployer) revert Unauthorized();
        // One-way kill switch: once the deployer has locked its own powers,
        // no privileged configuration call can ever be made again.
        if (deployerOperationsLocked) revert Unauthorized();
        _;
    }

    // ========== CONSTRUCTOR ==========

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {
        // Initialize allowed pool fee tiers
        allowedPoolFeeTiers[500] = true; // 0.05%
        allowedPoolFeeTiers[3000] = true; // 0.3%
        allowedPoolFeeTiers[10000] = true; // 1%
    }

    // ========== INITIALIZATION ==========

    /// @notice Permanently disable every `onlyDeployer` action. Irreversible.
    /// @dev Removes the deployer's ability to register/route facets or configure the
    ///      liquidity router. Must be the final step of the deployment script.
    ///      Deliberately does NOT use `onlyDeployer` so it stays callable after locking
    ///      is triggered; it re-checks the deployer address inline.
    function lockDeployer() external {
        if (msg.sender != deployer) revert Unauthorized();
        if (deployerOperationsLocked) revert AlreadyInitialized();
        deployerOperationsLocked = true;
        emit DeployerOperationsLocked(deployer);
    }

    /// @inheritdoc IwsXmrHub
    /// @dev Registers the five core facets and auto-builds the selector table by
    ///      querying each facet's selectors() list. The old Yield/Oracle facet
    ///      slots are gone — LiquidationAuctionFacet replaces LiquidationFacet.
    function registerFacets(
        address _vaultFacet,
        address _mintFacet,
        address _burnFacet,
        address _liquidationAuctionFacet,
        address _coLPFacet
    ) external onlyDeployer {
        if (vaultFacet != address(0)) revert AlreadyInitialized();
        if (
            _vaultFacet == address(0) || _mintFacet == address(0) || _burnFacet == address(0)
                || _liquidationAuctionFacet == address(0) || _coLPFacet == address(0)
        ) {
            revert ZeroAddress();
        }

        vaultFacet = _vaultFacet;
        mintFacet = _mintFacet;
        burnFacet = _burnFacet;
        liquidationAuctionFacet = _liquidationAuctionFacet;
        coLPFacet = _coLPFacet;

        facets[_vaultFacet] = true;
        facets[_mintFacet] = true;
        facets[_burnFacet] = true;
        facets[_liquidationAuctionFacet] = true;
        facets[_coLPFacet] = true;

        // Build selector table by querying each facet's selectors()
        _registerFacetSelectors(_vaultFacet);
        _registerFacetSelectors(_mintFacet);
        _registerFacetSelectors(_burnFacet);
        _registerFacetSelectors(_liquidationAuctionFacet);
        _registerFacetSelectors(_coLPFacet);

        emit FacetsRegistered(_vaultFacet, _mintFacet, _burnFacet, _liquidationAuctionFacet, _coLPFacet);
    }

    /// @notice Register all selectors from a facet into the routing table
    /// @dev Calls facet.selectors() and maps each selector to the facet address
    /// @dev Reverts if any selector is already registered to prevent silent overwrites
    function _registerFacetSelectors(address facet) private {
        (bool success, bytes memory data) = facet.staticcall(abi.encodeWithSignature("selectors()"));
        require(success, "Failed to get selectors");

        bytes4[] memory sels = abi.decode(data, (bytes4[]));
        for (uint256 i = 0; i < sels.length; i++) {
            if (_selectorToFacet[sels[i]] != address(0)) {
                revert("Selector collision");
            }
            _selectorToFacet[sels[i]] = facet;
        }
    }

    /// @inheritdoc IwsXmrHub
    /// @dev Used for facets beyond the five core slots. The deployer can only
    ///      add facets before lockDeployer() is called.
    function addFacet(address facet) external onlyDeployer {
        if (facet == address(0)) revert ZeroAddress();
        if (facets[facet]) revert AlreadyInitialized();
        facets[facet] = true;
        _registerFacetSelectors(facet);
        emit FacetAdded(facet);
    }

    /// @notice Add new selectors to the routing table
    /// @dev Only deployer can modify selector table
    function addSelectors(address facet, bytes4[] calldata selectors) external onlyDeployer {
        if (!facets[facet]) revert Unauthorized();

        for (uint256 i = 0; i < selectors.length; i++) {
            if (_selectorToFacet[selectors[i]] != address(0)) revert("Selector collision");
            _selectorToFacet[selectors[i]] = facet;
        }
    }

    /// @notice Remove selectors from the routing table
    /// @dev Only deployer can modify selector table
    function removeSelectors(bytes4[] calldata selectors) external onlyDeployer {
        for (uint256 i = 0; i < selectors.length; i++) {
            delete _selectorToFacet[selectors[i]];
        }
    }

    /// @inheritdoc IwsXmrHub
    function setLiquidityRouter(address router) external onlyDeployer {
        if (liquidityRouter != address(0)) revert AlreadyInitialized();
        if (router == address(0)) revert ZeroAddress();

        liquidityRouter = router;
        emit LiquidityRouterSet(router);
    }

    /// @notice Replace the liquidity router address (allows upgrades)
    /// @dev Only callable by deployer; emits same event as setLiquidityRouter
    function replaceLiquidityRouter(address router) external onlyDeployer {
        if (router == address(0)) revert ZeroAddress();
        liquidityRouter = router;
        emit LiquidityRouterSet(router);
    }

    /// @notice Configure the vault collateral asset. Callable once per
    ///         deployment phase by the deployer before lockDeployer().
    /// @dev    The collateral ERC-20 itself is the vault asset — no share
    ///         adapter, no underlying indirection. `collateralScale` =
    ///         10^(18 - token decimals) converts raw units to the normalized
    ///         18-dec internal denomination used by every threshold, lock,
    ///         bond, and auction quantity.
    /// @param _collateralToken The collateral ERC-20 (cbBTC, QQQB, SPY, ...)
    function setExternalAddresses(address _collateralToken) external onlyDeployer {
        if (_collateralToken == address(0)) revert ZeroAddress();
        if (collateralToken != address(0)) revert AlreadyInitialized();
        collateralToken = _collateralToken;
        uint8 decs = _tryDecimals(_collateralToken);
        collateralScale = decs >= 18 ? 1 : 10 ** uint256(18 - decs);
        emit ExternalAddressesSet(_collateralToken, collateralScale);
    }

    /// @notice Configure the endogenous wsXMR/collateral market-risk engine.
    /// @dev Callable only before deployer lock. The pool's multi-window TWAP and
    ///      time-weighted liquidity gate mint admission and liquidation triggering;
    ///      the auction remains the sole collateral-execution price mechanism.
    ///      Set pool or minLiquidity to zero to keep static fallback mode.
    function setEndogenousRiskConfig(address pool, uint256 minLiquidity) external onlyDeployer {
        endogenousRiskPool = pool;
        endogenousMinLiquidity = minLiquidity;
        _updateOracleSecurityCheckpoints();
        emit EndogenousRiskConfigSet(pool, minLiquidity);
    }

    /// @notice Configure the static minimum directional oracle-security floor.
    /// @dev Callable only before deployer lock. Normalized collateral units; zero means
    ///      no static floor, though debt-proportional security requirements still apply.
    function setEndogenousMinDepthValue(uint256 minDepthValue) external onlyDeployer {
        endogenousMinDepthValue = minDepthValue;
        _updateOracleSecurityCheckpoints();
        emit EndogenousMinDepthValueSet(minDepthValue);
    }

    /// @notice Read the active oracle-security model parameters.
    /// @dev Mutable parameters live in shared storage but are intentionally not
    ///      public in every facet, avoiding duplicated getter bytecode in all
    ///      delegate logic contracts.
    function getOracleSecurityModel()
        external
        view
        returns (
            uint256 assumedHonestDirectBps_,
            uint256 dolWsxmrWeightBps_,
            uint256 coLPCollateralWeightBps_,
            uint256 coLPWsxmrWeightBps_,
            uint256 oracleStressRatioBps_,
            uint256 oracleStressSqrtMinusOneBps_,
            uint256 mintSecurityMultipleBps_,
            uint256 fullSecurityMultipleBps_,
            uint256 vaultSecurityMultipleBps_,
            uint256 excessSecurityMultipleBps_
        )
    {
        return (
            ASSUMED_HONEST_DIRECT_BPS,
            DOL_WSXMR_WEIGHT_BPS,
            COLP_COLLATERAL_WEIGHT_BPS,
            COLP_WSXMR_WEIGHT_BPS,
            ORACLE_STRESS_RATIO_BPS,
            ORACLE_STRESS_SQRT_MINUS_ONE_BPS,
            MINT_SECURITY_MULTIPLE_BPS,
            FULL_SECURITY_MULTIPLE_BPS,
            VAULT_SECURITY_MULTIPLE_BPS,
            EXCESS_SECURITY_MULTIPLE_BPS
        );
    }

    /// @notice Tune the beta oracle-security model before deployer lock.
    /// @dev Weight inputs are basis points. The stress sqrt input must correspond
    ///      to the configured stress ratio; it is supplied rather than derived
    ///      on-chain so deployment calibration is explicit and deterministic.
    ///      These parameters govern activation throttles/proof requirements; they
    ///      do not change auction execution or atomic mint/burn settlement.
    function setOracleSecurityModel(
        uint256 assumedHonestDirectBps_,
        uint256 dolWsxmrWeightBps_,
        uint256 coLPCollateralWeightBps_,
        uint256 coLPWsxmrWeightBps_,
        uint256 oracleStressRatioBps_,
        uint256 oracleStressSqrtMinusOneBps_,
        uint256 mintSecurityMultipleBps_,
        uint256 fullSecurityMultipleBps_,
        uint256 vaultSecurityMultipleBps_,
        uint256 excessSecurityMultipleBps_
    ) external onlyDeployer {
        if (assumedHonestDirectBps_ > BPS_DENOMINATOR) revert IErrors.InvalidValue();
        if (dolWsxmrWeightBps_ > BPS_DENOMINATOR) revert IErrors.InvalidValue();
        if (coLPCollateralWeightBps_ > BPS_DENOMINATOR) revert IErrors.InvalidValue();
        if (coLPWsxmrWeightBps_ > BPS_DENOMINATOR) revert IErrors.InvalidValue();
        if (oracleStressRatioBps_ < BPS_DENOMINATOR) revert IErrors.InvalidValue();
        if (oracleStressRatioBps_ > 10 * BPS_DENOMINATOR) revert IErrors.InvalidValue();
        uint256 expectedSqrtMinusOne = _sqrt(oracleStressRatioBps_ * BPS_DENOMINATOR) - BPS_DENOMINATOR;
        if (oracleStressSqrtMinusOneBps_ != expectedSqrtMinusOne) revert IErrors.InvalidValue();

        ASSUMED_HONEST_DIRECT_BPS = assumedHonestDirectBps_;
        DOL_WSXMR_WEIGHT_BPS = dolWsxmrWeightBps_;
        COLP_COLLATERAL_WEIGHT_BPS = coLPCollateralWeightBps_;
        COLP_WSXMR_WEIGHT_BPS = coLPWsxmrWeightBps_;
        ORACLE_STRESS_RATIO_BPS = oracleStressRatioBps_;
        ORACLE_STRESS_SQRT_MINUS_ONE_BPS = oracleStressSqrtMinusOneBps_;
        MINT_SECURITY_MULTIPLE_BPS = mintSecurityMultipleBps_;
        FULL_SECURITY_MULTIPLE_BPS = fullSecurityMultipleBps_;
        VAULT_SECURITY_MULTIPLE_BPS = vaultSecurityMultipleBps_;
        EXCESS_SECURITY_MULTIPLE_BPS = excessSecurityMultipleBps_;
        _updateOracleSecurityCheckpoints();

        emit OracleSecurityModelSet(
            assumedHonestDirectBps_,
            dolWsxmrWeightBps_,
            coLPCollateralWeightBps_,
            coLPWsxmrWeightBps_,
            oracleStressRatioBps_,
            oracleStressSqrtMinusOneBps_,
            mintSecurityMultipleBps_,
            fullSecurityMultipleBps_,
            vaultSecurityMultipleBps_,
            excessSecurityMultipleBps_
        );
    }

    /// @notice Configure wsXMR-denominated fallback/bootstrap debt hard caps.
    /// @dev Callable only before deployer lock. Zero caps pause fallback minting.
    ///      These caps are intentionally dynamic system-debt limits even though the
    ///      static collateral threshold itself is immutable.
    function setBootstrapDebtCaps(uint256 globalDebtCap, uint256 vaultDebtCap) external onlyDeployer {
        bootstrapGlobalDebtCap = globalDebtCap;
        bootstrapVaultDebtCap = vaultDebtCap;
        emit BootstrapDebtCapsSet(globalDebtCap, vaultDebtCap);
    }

    /// @dev Best-effort ERC-20 decimals() probe; defaults to 18 on failure.
    function _tryDecimals(address token) private view returns (uint8) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!ok || data.length < 32) return 18;
        return abi.decode(data, (uint8));
    }

    // ========== FACET OPERATIONS ==========

    /// @inheritdoc IwsXmrHub
    function mintTokens(address to, uint256 amount) external onlyDelegateCall {
        IwsXMR(wsxmrToken).mint(to, amount);
    }

    /// @inheritdoc IwsXmrHub
    function burnTokens(address from, uint256 amount) external onlyDelegateCall {
        IwsXMR(wsxmrToken).burn(from, amount);
    }

    /// @inheritdoc IwsXmrHub
    function transferAsset(address token, address to, uint256 amount) external onlyDelegateCall {
        IERC20(token).safeTransfer(to, amount);
    }

    /// @inheritdoc IwsXmrHub
    function approveAsset(address token, address spender, uint256 amount) external onlyDelegateCall {
        IERC20(token).forceApprove(spender, amount);
    }

    // ========== REENTRANCY GUARDS ==========

    /// @inheritdoc IwsXmrHub
    function enterNonReentrant() external onlyDelegateCall {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;
    }

    function exitNonReentrant() external onlyDelegateCall {
        _reentrancyStatus = _NOT_ENTERED;
    }

    // ========== VIEW FUNCTIONS ==========

    /// @notice Get total number of active vaults
    function getVaultCount() external view returns (uint256) {
        return activeVaultCount;
    }

    /// @notice Get actual debt from normalized debt
    function getActualDebt(uint256 normalizedDebt) external view returns (uint256) {
        return (normalizedDebt * globalDebtIndex) / 1e18;
    }

    /// @notice Get the facet address for a given function selector
    /// @dev Allows external callers to bypass hub and call view functions directly on facets
    /// @param selector The function selector to look up
    /// @return The facet address that implements this function
    function getFacetAddress(bytes4 selector) external view returns (address) {
        return _selectorToFacet[selector];
    }

    /// @notice Get vault health ratio for a given LP
    /// @dev Direct implementation to avoid TSTORE in staticcall issue.
    ///      INFORMATIONAL ONLY — self-declared coverage:
    ///      freeCollateral / (debt × threshold) × RATIO_PRECISION.
    ///      This is not a solvency oracle — the LP sets the threshold.
    /// @param lpAddress The LP address to check
    /// @return ratio Coverage ratio at the effective static/market threshold
    function getVaultHealth(address lpAddress) external view returns (uint256 ratio) {
        Vault memory vault = _vaults[lpAddress];
        uint256 obligations = (vault.normalizedDebt * globalDebtIndex) / 1e18 + vault.pendingDebt + vault.interLPPayableTotal;
        uint256 freeCollateral =
            vault.collateralShares > vault.lockedCollateral ? vault.collateralShares - vault.lockedCollateral : 0;
        if (obligations == 0) return type(uint256).max;
        uint256 threshold = _coverageThreshold(vault);
        uint256 backing = freeCollateral + _conservativeCoLPBackingCredit(vault, obligations, threshold);
        uint256 required = (obligations * threshold) / WSXMR_DECIMALS;
        if (required == 0) return type(uint256).max;
        return (backing * RATIO_PRECISION) / required;
    }

    /// @notice Permissionless oracle-security checkpoint keeper hook.
    /// @dev Capital-enter/exit paths update checkpoints deterministically; this poke
    ///      lets keepers record price-only interruptions or continued health. The
    ///      function is safe for anyone to call because checkpoints only make activation
    ///      more conservative unless the current security measurement genuinely passes.
    function pokeOracleSecurity() external {
        _snapshotLastGoodRisk();
    }

    /// @notice Endogenous market-risk engine state, implemented directly on the
    ///         hub because EIP-1153 delegate context cannot enter staticcall.
    function getEndogenousRisk() external view returns (EndogenousRisk memory) {
        return _endogenousRisk();
    }

    /// @notice Whether the active endogenous engine proves a vault below its
    ///         liquidation coverage threshold. Direct hub implementation.
    function isVaultLiquidatable(address lpAddress) external view returns (bool) {
        EndogenousRisk memory risk = _endogenousRisk();
        if (!risk.liquidationActive) return false;
        Vault memory vault = _vaults[lpAddress];
        uint256 obligations = _totalObligations(vault);
        if (obligations == 0) return false;
        return !_marketLiquidationCoverageOk(vault, obligations, risk.liquidationThreshold);
    }

    /// @notice Get vault debt for a given LP
    /// @dev Direct implementation to avoid TSTORE in staticcall issue
    /// @param lpAddress The LP address to check
    /// @return The denormalized debt amount
    function getVaultDebt(address lpAddress) external view returns (uint256) {
        return (_vaults[lpAddress].normalizedDebt * globalDebtIndex) / 1e18;
    }

    /// @notice Get max wsXMR amount a vault can mint in a single transaction
    /// @dev Direct implementation to avoid TSTORE in staticcall issue.
    ///      Mirrors the bond-reserved coverage check in MintFacet so the
    ///      reported capacity is actually mintable. The mint's own debt is
    ///      excluded (mutually exclusive with the bond):
    ///        free·1e8 >= T·D0 + 1.1·x·T
    ///        x <= (free·1e8 − T·D0)·100 / (T·MINT_LOCK_RATIO)
    ///      Then capped by the vault's LP-quoted maxMintWsxmr.
    /// @param lpVault LP vault address
    /// @return maxWsxmrAmount Maximum wsXMR (8 decimals) that can be minted
    function getMintCapacity(address lpVault) external view returns (uint256 maxWsxmrAmount) {
        Vault memory vault = _vaults[lpVault];
        if (!vault.active || vaultFrozen[lpVault] || vaultKicks[lpVault].active) return 0;
        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) return 0;

        uint256 freeCollateral =
            vault.collateralShares > vault.lockedCollateral ? vault.collateralShares - vault.lockedCollateral : 0;
        if (freeCollateral == 0) return 0;

        uint256 actualDebt = (vault.normalizedDebt * globalDebtIndex) / 1e18;
        uint256 obligations = actualDebt + vault.pendingDebt + vault.interLPPayableTotal;
        uint256 headroom = freeCollateral * WSXMR_DECIMALS;
        uint256 committed = threshold * obligations;
        if (headroom <= committed) return 0;
        maxWsxmrAmount = ((headroom - committed) * RATIO_PRECISION) / (threshold * MINT_LOCK_RATIO);

        if (vault.maxDebtWsxmr > 0) {
            if (obligations >= vault.maxDebtWsxmr) return 0;
            uint256 debtRoom = vault.maxDebtWsxmr - obligations;
            if (maxWsxmrAmount > debtRoom) maxWsxmrAmount = debtRoom;
        }
        if (vault.maxMintWsxmr > 0 && maxWsxmrAmount > vault.maxMintWsxmr) {
            maxWsxmrAmount = vault.maxMintWsxmr;
        }
    }

    // ========== FALLBACK ==========

    /// @notice Receive ETH for griefing deposits and refunds
    receive() external payable {}

    /// @notice Route function calls to appropriate facets via delegatecall
    /// @dev Uses selector table for O(1) routing. Privileged hub functions verify
    ///      hub self-call provenance with msg.sender rather than EIP-1153 transient
    ///      storage, so diamond-routed view functions remain usable under eth_call/staticcall.
    fallback() external payable {
        address facet = _selectorToFacet[msg.sig];
        if (facet == address(0)) revert("Function does not exist");

        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let result := delegatecall(gas(), facet, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())

            switch result
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }
}
