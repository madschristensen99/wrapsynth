// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {ICoLPFacet} from "../interfaces/facets/ICoLPFacet.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";
import {IUniswapV3Pool} from "../interfaces/external/IUniswapV3Pool.sol";

/**
 * @title CoLPFacet
 * @notice Handles co-LP (co-liquidity-provision) operations for the wsXMR system
 * @dev 100% on-chain coordination: third-party users escrow wsXMR via requestCoLP
 *      and LPs fulfill on-chain from CoLPRequested events — no off-chain HTTP or
 *      signature channels.
 */
contract CoLPFacet is wsXmrStorage, ICoLPFacet {
    using SafeERC20 for IERC20;

    uint256 private constant COLP_QUOTE_AMOUNT_TOLERANCE_BPS = 100;

    // ========== ERRORS ==========

    error InvalidConfig();
    error InvalidRange();
    error PositionNotFound();
    error PositionInRange();
    error InsufficientLPBuffer();
    error InvalidQuoteAmount();
    error OracleLPNotFound();
    error OracleLPNotUnbonding();
    error OracleLPAlreadyUnbonding();
    error OracleLPUnbondingNotElapsed();
    error CoLPOracleUnbondingNotElapsed();

    // ========== CONSTRUCTOR ==========

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    // ========== MODIFIERS ==========

    modifier nonReentrant() {
        require(_reentrancyStatus != _ENTERED, "ReentrancyGuard");
        _reentrancyStatus = _ENTERED;
        _;
        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @dev Reverts if the vault has an active kick/auction or is frozen.
    modifier vaultNotBlocked(address lpVault) {
        if (vaultFrozen[lpVault]) revert VaultIsFrozen();
        if (vaultKicks[lpVault].active) revert KickActive();
        _;
    }

    // ========== CO-LP OPERATIONS ==========

    /// @inheritdoc ICoLPFacet
    function setMaxCoLPRange(uint16 newMaxBps) external nonReentrant vaultNotBlocked(msg.sender) {
        if (!_vaults[msg.sender].active) revert VaultDoesNotExist();
        if (newMaxBps < MIN_COLP_RANGE_BPS || newMaxBps > MAX_COLP_RANGE_BPS) {
            revert InvalidConfig();
        }
        _vaults[msg.sender].maxCoLPRangeBps = newMaxBps;
        emit CoLPRangePreferenceUpdated(msg.sender, newMaxBps);
    }

    /// @inheritdoc ICoLPFacet
    function getCoLPQuoteCollateralAmount(uint256 wsxmrAmount, int24 referenceTick) external view returns (uint256) {
        return _coLPQuoteCollateralAmount(wsxmrAmount, referenceTick);
    }

    /// @inheritdoc ICoLPFacet
    function getCoLPRequest(bytes32) external view returns (CoLPRequest memory) { revert(); }

    /// @inheritdoc ICoLPFacet
    /// @dev Direct opens are LP-only. Third parties submit an on-chain request via
    ///      `requestCoLP` which the LP fulfills from on-chain events via `fulfillCoLP`.
    function userOpenCoLP(address lpVault, uint256 wsxmrAmount, uint256 collateralAmount, uint256 deadline)
        external
        nonReentrant
        vaultNotBlocked(lpVault)
        returns (uint256 tokenId)
    {
        if (msg.sender != lpVault) revert Unauthorized();
        IERC20(wsxmrToken).safeTransferFrom(msg.sender, address(this), wsxmrAmount);
        return _userOpenCoLP(lpVault, msg.sender, wsxmrAmount, collateralAmount, deadline, false, false);
    }

    /// @notice LP opens a full-range co-LP position that opts into oracle-credit
    ///         unbonding. Exit requires startCoLPOracleUnbonding plus the fixed delay.
    function userOpenOracleCoLP(address lpVault, uint256 wsxmrAmount, uint256 collateralAmount, uint256 deadline)
        external
        nonReentrant
        vaultNotBlocked(lpVault)
        returns (uint256 tokenId)
    {
        if (msg.sender != lpVault) revert Unauthorized();
        IERC20(wsxmrToken).safeTransferFrom(msg.sender, address(this), wsxmrAmount);
        return _userOpenCoLP(lpVault, msg.sender, wsxmrAmount, collateralAmount, deadline, false, true);
    }

    // ========== SPLIT REQUEST STUBS ==========
    // Implementations live in CoLPRequestFacet and are omitted from selectors below.
    function requestCoLP(address, uint256, uint256) external nonReentrant returns (bytes32) { revert(); }
    function requestOracleCoLP(address, uint256, uint256) external nonReentrant returns (bytes32) { revert(); }
    function fulfillCoLP(bytes32, uint256, int24) external nonReentrant returns (uint256) { revert(); }
    function cancelCoLPRequest(bytes32) external nonReentrant { revert(); }

    function _userOpenCoLP(
        address lpVault,
        address positionUser,
        uint256 wsxmrAmount,
        uint256 collateralAmount,
        uint256 deadline,
        bool enforceTwoSided,
        bool oracleEligible
    ) internal returns (uint256 tokenId) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (!_vaults[lpVault].active) revert VaultDoesNotExist();
        if (wsxmrAmount == 0) revert ZeroAmount();
        if (collateralAmount == 0) revert ZeroAmount();

        if (enforceTwoSided) {
            _checkCoLPSpotVsTwap();
        }

        Vault storage vault = _vaults[lpVault];

        uint256 collateralNorm = _normFromRaw(collateralAmount);
        uint256 availableIdle =
            vault.collateralShares > vault.lockedCollateral ? vault.collateralShares - vault.lockedCollateral : 0;
        if (availableIdle < collateralNorm) revert InsufficientLPBuffer();

        vault.collateralShares -= collateralNorm;

        uint16 rangeBps = vault.maxCoLPRangeBps > 0 ? vault.maxCoLPRangeBps : uint16(DEFAULT_COLP_RANGE_BPS);
        uint256 collateralConsumed;
        uint256 wsxmrConsumed;
        (tokenId, collateralConsumed, wsxmrConsumed) =
            _mintCoLPPosition(lpVault, positionUser, collateralAmount, wsxmrAmount, rangeBps, deadline, oracleEligible);

        if (enforceTwoSided && (wsxmrConsumed == 0 || collateralConsumed == 0)) {
            revert ZeroAmount();
        }

        // M2: Reconcile accounting with actual consumed amounts. Leftover tokens swept back to hub.
        uint256 leftoverCollateral = collateralAmount > collateralConsumed ? collateralAmount - collateralConsumed : 0;
        uint256 leftoverWsxmr = wsxmrAmount > wsxmrConsumed ? wsxmrAmount - wsxmrConsumed : 0;
        if (leftoverCollateral > 0) {
            vault.collateralShares += _normFromRaw(leftoverCollateral);
        }
        if (leftoverWsxmr > 0) {
            pendingReturns[positionUser][wsxmrToken] += leftoverWsxmr;
        }

        // Verify vault remains covered at its effective coverage threshold post-deploy
        // AND retains an idle redemption buffer when carrying debt obligations.
        _requireThresholdCoverage(lpVault, vault);
        _requireIdleRedemptionBuffer(vault);
    }

    /// @notice Begin unbonding an oracle-eligible co-LP position. Either capital
    ///         owner may initiate exit; oracle credit is removed immediately even
    ///         though the liquidity remains in the pool until the delay elapses.
    function startCoLPOracleUnbonding(uint256 tokenId) external nonReentrant {
        PositionMetadata storage meta = _positionMetadata[tokenId];
        if (meta.vaultOwner == address(0)) revert PositionNotFound();
        if (!meta.oracleEligible) revert InvalidRange();
        if (meta.vaultOwner != msg.sender && meta.user != msg.sender) revert Unauthorized();
        if (meta.unbondingStart != 0) revert OracleLPAlreadyUnbonding();

        meta.unbondingStart = block.timestamp;
        _removeCoLPOracleLiquidity(meta.vaultOwner, meta.liquidity);
        _updateOracleSecurityCheckpoints();
        emit OracleLPUnbondingStarted(tokenId, msg.sender, block.timestamp + ORACLE_LP_UNBONDING_SECONDS);
    }

    // ========== SPLIT POSITION/VIEW STUBS ==========
    // Implementations live in CoLPPositionFacet and these selectors are omitted below.
    function collectCoLPFees(uint256) external nonReentrant { revert(); }
    function unwindCoLP(uint256, uint256) external nonReentrant { revert(); }
    function getCoLPCapacity(address) external view returns (uint256) { revert(); }
    function rebalanceCoLP(uint256, uint16, uint256) external nonReentrant { revert(); }

    // ========== SPLIT POSITION/VIEW STUBS ==========
    function getPositionMetadata(uint256) external view returns (PositionMetadata memory) { revert(); }
    function getUserPositions(address) external view returns (uint256[] memory) { revert(); }

    // ========== DIAMOND INTROSPECTION ==========

    /// @notice Returns all function selectors implemented by this facet
    /// @dev selectors() itself is deliberately NOT registered — the hub calls
    ///      it directly on the facet address during registration.
    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = this.setMaxCoLPRange.selector;
        sels[1] = this.userOpenCoLP.selector;
        sels[2] = this.getCoLPQuoteCollateralAmount.selector;
        sels[3] = this.userOpenOracleCoLP.selector;
        sels[4] = this.startCoLPOracleUnbonding.selector;
        return sels;
    }

    // ========== INTERNAL FUNCTIONS ==========

    /// @dev Quote-specific anti-manipulation check. The LP signs a reference tick
    ///      it considers fair; execution is valid only within ±100 ticks (~1%) of
    ///      that tick. This protects signed opens even before endogenous TWAP activation.
    function _checkCoLPSpotNearTick(int24 referenceTick) internal view {
        address pool = IwsXmrLiquidityRouter(liquidityRouter).pool();
        (, int24 tick,,,,,) = IUniswapV3Pool(pool).slot0();
        int24 diff = tick > referenceTick ? tick - referenceTick : referenceTick - tick;
        if (diff > 100) revert SpotPriceDeviation();
    }

    function _checkCoLPSpotVsTwap() internal view {
        EndogenousRisk memory risk = _endogenousRisk();
        if (!risk.active) return;

        (, int24 spotTick,,,,,) = IUniswapV3Pool(endogenousRiskPool).slot0();
        uint256 spotPrice =
            _quoteAtTick(spotTick, uint128(WSXMR_DECIMALS), wsxmrToken, collateralToken) * _collateralScale();

        uint256 upper = (risk.shortPrice * (BPS_DENOMINATOR + COLP_SPOT_TWAP_MAX_DEVIATION_BPS)) / BPS_DENOMINATOR;
        uint256 lower = (risk.shortPrice * (BPS_DENOMINATOR - COLP_SPOT_TWAP_MAX_DEVIATION_BPS)) / BPS_DENOMINATOR;
        if (spotPrice > upper || spotPrice < lower) revert SpotPriceDeviation();
    }

    /// @dev Bind the signed leg amounts to the signed reference tick. Because
    ///      unwind proceeds are owned 50/50 in both tokens, the initial legs
    ///      must represent approximately equal value; otherwise the user would
    ///      receive a permanent gift from the LP at the first unwind. The tick
    ///      is part of the LP's signed quote, so this is a bilateral price
    ///      commitment rather than a trusted oracle read.
    function _checkCoLPQuoteAmounts(uint256 wsxmrAmount, uint256 collateralAmount, int24 referenceTick) internal view {
        uint256 expectedCollateral = _coLPQuoteCollateralAmount(wsxmrAmount, referenceTick);
        if (expectedCollateral == 0) revert InvalidQuoteAmount();
        uint256 tolerance = (expectedCollateral * COLP_QUOTE_AMOUNT_TOLERANCE_BPS) / BPS_DENOMINATOR;
        if (collateralAmount < expectedCollateral - tolerance || collateralAmount > expectedCollateral + tolerance) {
            revert InvalidQuoteAmount();
        }
    }

    function _coLPQuoteCollateralAmount(uint256 wsxmrAmount, int24 referenceTick) internal view returns (uint256) {
        if (wsxmrAmount == 0 || wsxmrAmount > type(uint128).max) return 0;
        return _quoteAtTick(referenceTick, uint128(wsxmrAmount), wsxmrToken, collateralToken);
    }

    /// @dev Post-deploy coverage check using conservative forced-unwind co-LP backing.
    ///      Deployed collateral face value is not counted as immediately recoverable.
    function _requireThresholdCoverage(address lpVault, Vault storage vault) internal view {
        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) revert BelowMinThreshold();

        uint256 debt = _totalObligations(vault);
        uint256 backing = _freeCollateral(vault) + _conservativeCoLPBackingCredit(vault, debt, threshold);

        if (backing < _requiredCollateral(debt, threshold)) {
            revert InsufficientCollateral();
        }
        lpVault; // silence unused-param warning (struct already loaded)
    }

    function _requireIdleRedemptionBuffer(Vault storage vault) internal view {
        uint256 obligations = _totalObligations(vault);
        if (obligations == 0 || vault.deployedCollateral == 0) return;
        uint256 minIdle =
            (_requiredCollateral(obligations, _coverageThreshold(vault)) * MIN_IDLE_REDEMPTION_BPS) / BPS_DENOMINATOR;
        if (_freeCollateral(vault) < minIdle) revert InsufficientLPBuffer();
    }

    function _unwindAndDistribute(uint256 tokenId, bool fromLiquidation) internal {
        PositionMetadata memory meta = _positionMetadata[tokenId];
        Vault storage vault = _vaults[meta.vaultOwner];

        (uint256 collOut, uint256 wsxmrOut) =
            IwsXmrLiquidityRouter(liquidityRouter).drainPosition(tokenId, uint16(DEFAULT_COLP_SLIPPAGE_BPS));

        if (vault.deployedCollateral >= meta.collateralOriginal) {
            vault.deployedCollateral -= meta.collateralOriginal;
        } else {
            vault.deployedCollateral = 0;
        }
        if (vault.deployedWsxmr >= meta.wsxmrOriginal) {
            vault.deployedWsxmr -= meta.wsxmrOriginal;
        } else {
            vault.deployedWsxmr = 0;
        }
        _removeProtocolCoLPLiquidity(meta.vaultOwner, meta.liquidity);
        if (meta.oracleEligible && meta.unbondingStart == 0) {
            _removeCoLPOracleLiquidity(meta.vaultOwner, meta.liquidity);
        }
        _updateOracleSecurityCheckpoints();

        // 50/50 split of both tokens — see _distributeCoLPProceeds. The vault's
        // wsXMR share burns against its debt; the user receives their half of
        // each token. Unwind timing is neutral regardless of price composition.
        _distributeCoLPProceeds(vault, meta.user, collOut, wsxmrOut);

        _removePositionFromArrays(tokenId, meta.vaultOwner, meta.user);
        delete _positionMetadata[tokenId];

        emit CoLPUnwound(tokenId, meta.vaultOwner, meta.user, collOut, wsxmrOut, fromLiquidation);
    }

    function _removePositionFromArrays(uint256 tokenId, address vaultAddr, address userAddr) internal {
        uint256[] storage vpos = _vaultPositions[vaultAddr];
        for (uint256 i = 0; i < vpos.length; i++) {
            if (vpos[i] == tokenId) {
                vpos[i] = vpos[vpos.length - 1];
                vpos.pop();
                break;
            }
        }
        uint256[] storage upos = _userPositions[userAddr];
        for (uint256 i = 0; i < upos.length; i++) {
            if (upos[i] == tokenId) {
                upos[i] = upos[upos.length - 1];
                upos.pop();
                break;
            }
        }
    }

    function _deployToNewPosition(
        address lpVault,
        address user,
        uint256 collateralAmount,
        uint256 wsxmrAmount,
        uint16 rangeBps,
        uint256 deadline
    ) internal returns (uint256 tokenId) {
        Vault storage vault = _vaults[lpVault];
        uint256 collateralConsumed;
        uint256 wsxmrConsumed;
        (tokenId, collateralConsumed, wsxmrConsumed) =
            _mintCoLPPosition(lpVault, user, collateralAmount, wsxmrAmount, rangeBps, deadline, false);

        // M2: Reconcile accounting with actual consumed amounts — rebalance proceeds
        // are already 50/50 co-owned, so any unconsumed leftovers split 50/50 too.
        uint256 leftoverCollateral = collateralAmount > collateralConsumed ? collateralAmount - collateralConsumed : 0;
        uint256 leftoverWsxmr = wsxmrAmount > wsxmrConsumed ? wsxmrAmount - wsxmrConsumed : 0;
        if (leftoverCollateral > 0 || leftoverWsxmr > 0) {
            _distributeCoLPProceeds(vault, user, leftoverCollateral, leftoverWsxmr);
        }

        _requireThresholdCoverage(lpVault, vault);
    }

    function _mintCoLPPosition(
        address lpVault,
        address positionUser,
        uint256 collateralAmount,
        uint256 wsxmrAmount,
        uint16 rangeBps,
        uint256 deadline,
        bool oracleEligible
    ) internal returns (uint256 tokenId, uint256 collateralConsumed, uint256 wsxmrConsumed) {
        Vault storage vault = _vaults[lpVault];

        // collateralAmount is raw collateral — the pool's quote token
        IERC20(collateralToken).safeTransfer(liquidityRouter, collateralAmount);
        IERC20(wsxmrToken).safeTransfer(liquidityRouter, wsxmrAmount);

        uint256 _tokenId;
        uint128 liquidity;
        int24 tickLower;
        int24 tickUpper;
        uint256 _collateralConsumed;
        uint256 _wsxmrConsumed;
        if (oracleEligible) {
            (
                _tokenId,
                liquidity,
                tickLower,
                tickUpper,
                _collateralConsumed,
                _wsxmrConsumed
            ) = IwsXmrLiquidityRouter(liquidityRouter)
                .mintFullRangePosition(collateralAmount, wsxmrAmount, deadline, uint16(DEFAULT_COLP_SLIPPAGE_BPS));
        } else {
            (
                _tokenId,
                liquidity,
                tickLower,
                tickUpper,
                _collateralConsumed,
                _wsxmrConsumed
            ) = IwsXmrLiquidityRouter(liquidityRouter)
                .mintConcentratedPosition(
                    collateralAmount, wsxmrAmount, rangeBps, deadline, uint16(DEFAULT_COLP_SLIPPAGE_BPS)
                );
        }
        tokenId = _tokenId;
        collateralConsumed = _collateralConsumed;
        wsxmrConsumed = _wsxmrConsumed;

        vault.deployedCollateral += _normFromRaw(collateralConsumed);
        vault.deployedWsxmr += wsxmrConsumed;
        _addProtocolCoLPLiquidity(lpVault, liquidity, oracleEligible);

        if (_vaultPositions[lpVault].length >= MAX_COLP_POSITIONS_PER_VAULT) revert TooManyCoLPPositions();
        _positionMetadata[tokenId] = PositionMetadata({
            vaultOwner: lpVault,
            user: positionUser,
            collateralOriginal: _normFromRaw(collateralConsumed),
            wsxmrOriginal: wsxmrConsumed,
            tickLower: tickLower,
            tickUpper: tickUpper,
            liquidity: liquidity,
            createdAt: block.timestamp,
            oracleEligible: oracleEligible,
            unbondingStart: 0
        });
        if (oracleEligible) _addCoLPOracleLiquidity(lpVault, liquidity);
        _updateOracleSecurityCheckpoints();
        _vaultPositions[lpVault].push(tokenId);
        _userPositions[positionUser].push(tokenId);

        emit CoLPDeployed(lpVault, positionUser, tokenId, collateralConsumed, wsxmrConsumed, rangeBps);
    }
}
