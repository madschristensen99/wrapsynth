// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IErrors} from "../interfaces/IErrors.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";

/// @notice Co-LP position lifecycle and views split from CoLPFacet for EIP-170
///         size headroom. Open/request coordination remains in CoLPFacet; this
///         facet owns fee collection, unwind, rebalance, and position reads.
contract CoLPPositionFacet is wsXmrStorage, IErrors {
    using SafeERC20 for IERC20;

    error InvalidRange();
    error PositionNotFound();
    error PositionInRange();
    error CoLPOracleUnbondingNotElapsed();

    event CoLPFeesCollected(uint256 indexed tokenId, uint256 collateralFees, uint256 wsxmrFees);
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
        address actor,
        uint16 newRangeBps
    );
    event CoLPDeployed(
        address indexed lpVault,
        address indexed user,
        uint256 indexed tokenId,
        uint256 collateralAmount,
        uint256 wsxmrAmount,
        uint16 rangeBps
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

    function collectCoLPFees(uint256 tokenId) external nonReentrant {
        PositionMetadata memory meta = _positionMetadata[tokenId];
        if (meta.vaultOwner == address(0)) revert PositionNotFound();
        if (meta.vaultOwner != msg.sender && meta.user != msg.sender) revert Unauthorized();

        (uint256 collFees, uint256 wsxmrFees) = IwsXmrLiquidityRouter(liquidityRouter).collectFees(tokenId);

        if (collFees > 0) {
            uint256 vaultColl = collFees / 2;
            uint256 userColl = collFees - vaultColl;
            if (vaultColl > 0) pendingReturns[meta.vaultOwner][collateralToken] += vaultColl;
            if (userColl > 0) pendingReturns[meta.user][collateralToken] += userColl;
        }
        if (wsxmrFees > 0) {
            uint256 vaultWsxmr = wsxmrFees / 2;
            uint256 userWsxmr = wsxmrFees - vaultWsxmr;
            if (vaultWsxmr > 0) pendingReturns[meta.vaultOwner][wsxmrToken] += vaultWsxmr;
            if (userWsxmr > 0) pendingReturns[meta.user][wsxmrToken] += userWsxmr;
        }

        emit CoLPFeesCollected(tokenId, collFees, wsxmrFees);
    }

    function unwindCoLP(uint256 tokenId, uint256 deadline) external nonReentrant {
        if (block.timestamp > deadline) revert DeadlineExpired();
        PositionMetadata memory meta = _positionMetadata[tokenId];
        if (meta.vaultOwner != msg.sender && meta.user != msg.sender) revert Unauthorized();
        if (vaultFrozen[meta.vaultOwner]) revert VaultIsFrozen();
        if (vaultKicks[meta.vaultOwner].active) revert KickActive();
        if (meta.oracleEligible) {
            if (meta.unbondingStart == 0 || block.timestamp < meta.unbondingStart + ORACLE_LP_UNBONDING_SECONDS) {
                revert CoLPOracleUnbondingNotElapsed();
            }
        }

        _unwindAndDistribute(tokenId, false);
    }

    function rebalanceCoLP(uint256 tokenId, uint16 newRangeBps, uint256 deadline) external nonReentrant {
        if (block.timestamp > deadline) revert DeadlineExpired();
        PositionMetadata memory meta = _positionMetadata[tokenId];
        if (meta.vaultOwner == address(0)) revert PositionNotFound();
        if (vaultFrozen[meta.vaultOwner]) revert VaultIsFrozen();
        if (vaultKicks[meta.vaultOwner].active) revert KickActive();

        Vault storage vault = _vaults[meta.vaultOwner];
        if (meta.oracleEligible) revert InvalidRange();
        if (newRangeBps < MIN_COLP_RANGE_BPS || newRangeBps > vault.maxCoLPRangeBps) revert InvalidRange();

        bool outOfRange = IwsXmrLiquidityRouter(liquidityRouter).isPositionOutOfRange(tokenId);
        bool isOwner = msg.sender == meta.vaultOwner;
        if (!isOwner && msg.sender != meta.user) revert Unauthorized();
        if (!outOfRange && !isOwner) revert PositionInRange();

        address user = meta.user;
        (uint256 collOut, uint256 wsxmrOut) =
            IwsXmrLiquidityRouter(liquidityRouter).drainPosition(tokenId, uint16(DEFAULT_COLP_SLIPPAGE_BPS));

        _removePositionFromArrays(tokenId, meta.vaultOwner, user);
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
        delete _positionMetadata[tokenId];

        if (collOut > 0 && wsxmrOut > 0) {
            uint256 newTokenId = _deployToNewPosition(meta.vaultOwner, user, collOut, wsxmrOut, newRangeBps, deadline);
            emit CoLPRebalanced(tokenId, newTokenId, meta.vaultOwner, user, msg.sender, newRangeBps);
        } else {
            _distributeCoLPProceeds(vault, user, collOut, wsxmrOut);
            emit CoLPUnwound(tokenId, meta.vaultOwner, user, collOut, wsxmrOut, false);
        }
    }

    function getCoLPCapacity(address lpVault) external view returns (uint256 maxWsxmrAcceptable) {
        Vault memory vault = _vaults[lpVault];
        if (!vault.active) return 0;

        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) return 0;

        uint256 availableIdle = _freeCollateral(vault);
        if (availableIdle == 0) return 0;

        uint256 supportable = (availableIdle * WSXMR_DECIMALS) / threshold;
        uint256 debt = _denormalizeDebt(vault.normalizedDebt);
        maxWsxmrAcceptable = supportable > debt ? supportable - debt : 0;
    }

    function getPositionMetadata(uint256 tokenId) external view returns (PositionMetadata memory) {
        return _positionMetadata[tokenId];
    }

    function getUserPositions(address user) external view returns (uint256[] memory) {
        return _userPositions[user];
    }

    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](6);
        sels[0] = this.collectCoLPFees.selector;
        sels[1] = this.unwindCoLP.selector;
        sels[2] = this.rebalanceCoLP.selector;
        sels[3] = this.getCoLPCapacity.selector;
        sels[4] = this.getPositionMetadata.selector;
        sels[5] = this.getUserPositions.selector;
        return sels;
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

        uint256 leftoverCollateral = collateralAmount > collateralConsumed ? collateralAmount - collateralConsumed : 0;
        uint256 leftoverWsxmr = wsxmrAmount > wsxmrConsumed ? wsxmrAmount - wsxmrConsumed : 0;
        if (leftoverCollateral > 0 || leftoverWsxmr > 0) {
            _distributeCoLPProceeds(vault, user, leftoverCollateral, leftoverWsxmr);
        }

        _requireThresholdCoverage(vault);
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

        IERC20(collateralToken).safeTransfer(liquidityRouter, collateralAmount);
        IERC20(wsxmrToken).safeTransfer(liquidityRouter, wsxmrAmount);

        uint128 liquidity;
        int24 tickLower;
        int24 tickUpper;
        if (oracleEligible) {
            (tokenId, liquidity, tickLower, tickUpper, collateralConsumed, wsxmrConsumed) =
                IwsXmrLiquidityRouter(liquidityRouter)
                    .mintFullRangePosition(collateralAmount, wsxmrAmount, deadline, uint16(DEFAULT_COLP_SLIPPAGE_BPS));
        } else {
            (tokenId, liquidity, tickLower, tickUpper, collateralConsumed, wsxmrConsumed) =
                IwsXmrLiquidityRouter(liquidityRouter)
                    .mintConcentratedPosition(
                        collateralAmount, wsxmrAmount, rangeBps, deadline, uint16(DEFAULT_COLP_SLIPPAGE_BPS)
                    );
        }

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

    function _requireThresholdCoverage(Vault storage vault) internal view {
        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) revert BelowMinThreshold();
        uint256 debt = _totalObligations(vault);
        uint256 backing = _freeCollateral(vault) + _conservativeCoLPBackingCredit(vault, debt, threshold);
        if (backing < _requiredCollateral(debt, threshold)) revert InsufficientCollateral();
    }
}
