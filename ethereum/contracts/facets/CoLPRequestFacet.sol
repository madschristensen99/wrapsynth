// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IErrors} from "../interfaces/IErrors.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";
import {IUniswapV3Pool} from "../interfaces/external/IUniswapV3Pool.sol";

/// @notice On-chain co-LP request escrow and LP fulfillment, split from direct
///         co-LP opening for EIP-170 size headroom.
contract CoLPRequestFacet is wsXmrStorage, IErrors {
    using SafeERC20 for IERC20;

    uint256 private constant COLP_QUOTE_AMOUNT_TOLERANCE_BPS = 100;

    error InsufficientLPBuffer();
    error InvalidQuoteAmount();
    error PositionNotFound();
    error InvalidRange();
    error OracleLPAlreadyUnbonding();
    error OracleLPNotUnbonding();
    error OracleLPUnbondingNotElapsed();
    error CoLPOracleUnbondingNotElapsed();

    event CoLPRequested(bytes32 indexed requestId, address indexed lpVault, address indexed user, uint256 wsxmrAmount, uint256 deadline);
    event CoLPFulfilled(bytes32 indexed requestId, uint256 indexed tokenId);
    event CoLPCancelled(bytes32 indexed requestId, address indexed user, uint256 wsxmrAmount);
    event CoLPDeployed(
        address indexed lpVault,
        address indexed user,
        uint256 indexed tokenId,
        uint256 collateralAmount,
        uint256 wsxmrAmount,
        uint16 rangeBps
    );
    event CoLPUnwound(
        uint256 indexed tokenId,
        address indexed vault,
        address indexed user,
        uint256 collateralReturned,
        uint256 wsxmrReturned,
        bool liquidationTriggered
    );
    event CoLPRebalanced(
        uint256 indexed oldTokenId,
        uint256 indexed newTokenId,
        address indexed vault,
        address user,
        address keeper,
        uint16 newRangeBps
    );

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    modifier nonReentrant() {
        require(_reentrancyStatus != _ENTERED, "ReentrancyGuard");
        _reentrancyStatus = _ENTERED;
        _;
        _reentrancyStatus = _NOT_ENTERED;
    }

    modifier vaultNotBlocked(address lpVault) {
        if (vaultFrozen[lpVault]) revert VaultIsFrozen();
        if (vaultKicks[lpVault].active) revert KickActive();
        _;
    }

    function requestCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline)
        external
        nonReentrant
        vaultNotBlocked(lpVault)
        returns (bytes32 requestId)
    {
        if (msg.sender == lpVault) revert Unauthorized();
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (!_vaults[lpVault].active) revert VaultDoesNotExist();
        if (wsxmrAmount == 0) revert ZeroAmount();

        IERC20(wsxmrToken).safeTransferFrom(msg.sender, address(this), wsxmrAmount);

        requestId = keccak256(abi.encodePacked(msg.sender, lpVault, wsxmrAmount, deadline, ++_requestNonce));
        coLPRequests[requestId] = CoLPRequest({
            requestId: requestId,
            lpVault: lpVault,
            user: msg.sender,
            wsxmrAmount: wsxmrAmount,
            deadline: deadline,
            tokenId: 0,
            status: CoLPRequestStatus.REQUESTED,
            oracleEligible: false
        });

        emit CoLPRequested(requestId, lpVault, msg.sender, wsxmrAmount, deadline);
    }

    /// @notice User escrows wsXMR for a full-range oracle-eligible co-LP request.
    ///         Fulfilled positions are unbonding-delayed and receive discounted credit.
    function requestOracleCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline)
        external
        nonReentrant
        vaultNotBlocked(lpVault)
        returns (bytes32 requestId)
    {
        if (msg.sender == lpVault) revert Unauthorized();
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (!_vaults[lpVault].active) revert VaultDoesNotExist();
        if (wsxmrAmount == 0) revert ZeroAmount();

        IERC20(wsxmrToken).safeTransferFrom(msg.sender, address(this), wsxmrAmount);

        requestId = keccak256(abi.encodePacked(msg.sender, lpVault, wsxmrAmount, deadline, ++_requestNonce, true));
        coLPRequests[requestId] = CoLPRequest({
            requestId: requestId,
            lpVault: lpVault,
            user: msg.sender,
            wsxmrAmount: wsxmrAmount,
            deadline: deadline,
            tokenId: 0,
            status: CoLPRequestStatus.REQUESTED,
            oracleEligible: true
        });

        emit CoLPRequested(requestId, lpVault, msg.sender, wsxmrAmount, deadline);
    }

    function fulfillCoLP(bytes32 requestId, uint256 collateralAmount, int24 referenceTick)
        external
        nonReentrant
        returns (uint256 tokenId)
    {
        CoLPRequest storage req = coLPRequests[requestId];
        if (req.status != CoLPRequestStatus.REQUESTED) revert InvalidStatus();
        if (msg.sender != req.lpVault) revert Unauthorized();
        if (vaultFrozen[req.lpVault]) revert VaultIsFrozen();
        if (vaultKicks[req.lpVault].active) revert KickActive();

        _checkCoLPSpotNearTick(referenceTick);
        _checkCoLPQuoteAmounts(req.wsxmrAmount, collateralAmount, referenceTick);

        req.status = CoLPRequestStatus.COMPLETED;
        tokenId = _userOpenCoLP(req.lpVault, req.user, req.wsxmrAmount, collateralAmount, req.deadline, true, req.oracleEligible);
        req.tokenId = tokenId;

        emit CoLPFulfilled(requestId, tokenId);
    }

    function cancelCoLPRequest(bytes32 requestId) external nonReentrant {
        CoLPRequest storage req = coLPRequests[requestId];
        if (req.status != CoLPRequestStatus.REQUESTED) revert InvalidStatus();
        if (msg.sender != req.user && msg.sender != req.lpVault && block.timestamp <= req.deadline) {
            revert Unauthorized();
        }

        req.status = CoLPRequestStatus.CANCELLED;
        IERC20(wsxmrToken).safeTransfer(req.user, req.wsxmrAmount);

        emit CoLPCancelled(requestId, req.user, req.wsxmrAmount);
    }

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

    function getCoLPRequest(bytes32 requestId) external view returns (CoLPRequest memory) {
        return coLPRequests[requestId];
    }

    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = this.requestCoLP.selector;
        sels[1] = this.requestOracleCoLP.selector;
        sels[2] = this.fulfillCoLP.selector;
        sels[3] = this.cancelCoLPRequest.selector;
        sels[4] = this.getCoLPRequest.selector;
        return sels;
    }
}
