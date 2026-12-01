// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IwsXmrLiquidityRouter} from "../interfaces/router/IwsXmrLiquidityRouter.sol";
import {IErrors} from "../interfaces/IErrors.sol";

/// @title OracleLPFacet
/// @notice External canonical-liquidity path: externally funded, full-range,
///         time-delayed liquidity.
/// @dev Kept separate from CoLPFacet to stay below the EIP-170 contract-size limit.
///      In the simplified oracle this receives exactly the same canonical security
///      weight as protocol co-LP; the unbonding delay is a liquidity commitment,
///      not a provenance or independence weight.
contract OracleLPFacet is wsXmrStorage, IErrors {
    using SafeERC20 for IERC20;

    event OracleLPDeposited(
        uint256 indexed tokenId,
        address indexed owner,
        uint128 liquidity,
        uint256 collateralAmount,
        uint256 wsxmrAmount
    );
    event OracleLPUnbondingStarted(uint256 indexed tokenId, address indexed owner, uint256 withdrawableAt);
    event OracleLPWithdrawn(
        uint256 indexed tokenId,
        address indexed owner,
        uint128 liquidity,
        uint256 collateralReturned,
        uint256 wsxmrReturned
    );
    event OracleLPFeesCollected(uint256 indexed tokenId, address indexed owner, uint256 collateralFees, uint256 wsxmrFees);

    error InvalidConfig();
    error OracleLPNotFound();
    error OracleLPNotUnbonding();
    error OracleLPAlreadyUnbonding();
    error OracleLPUnbondingNotElapsed();

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    modifier nonReentrant() {
        require(_reentrancyStatus != _ENTERED, "ReentrancyGuard");
        _reentrancyStatus = _ENTERED;
        _;
        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @notice Deposit externally owned collateral and wsXMR into a protocol-mediated
    ///         full-range oracle-liquidity position. Unused leg remnants are refunded.
    function depositOracleLP(uint256 collateralAmount, uint256 wsxmrAmount, uint256 deadline)
        external
        nonReentrant
        returns (uint256 tokenId)
    {
        if (collateralAmount == 0 || wsxmrAmount == 0) revert ZeroAmount();
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (liquidityRouter == address(0)) revert InvalidConfig();

        IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), collateralAmount);
        IERC20(wsxmrToken).safeTransferFrom(msg.sender, address(this), wsxmrAmount);
        IERC20(collateralToken).safeTransfer(liquidityRouter, collateralAmount);
        IERC20(wsxmrToken).safeTransfer(liquidityRouter, wsxmrAmount);

        (
            uint256 mintedTokenId,
            uint128 liquidity,
            int24 tickLower,
            int24 tickUpper,
            uint256 collateralConsumed,
            uint256 wsxmrConsumed
        ) = IwsXmrLiquidityRouter(liquidityRouter)
            .mintFullRangePosition(collateralAmount, wsxmrAmount, deadline, uint16(DEFAULT_COLP_SLIPPAGE_BPS));

        if (liquidity == 0) revert ZeroAmount();
        tokenId = mintedTokenId;

        uint256 collateralRefund = collateralAmount - collateralConsumed;
        uint256 wsxmrRefund = wsxmrAmount - wsxmrConsumed;
        if (collateralRefund > 0) IERC20(collateralToken).safeTransfer(msg.sender, collateralRefund);
        if (wsxmrRefund > 0) IERC20(wsxmrToken).safeTransfer(msg.sender, wsxmrRefund);

        oracleLPPositions[tokenId] = OracleLPPosition({
            owner: msg.sender,
            liquidity: liquidity,
            collateralOriginal: collateralConsumed,
            wsxmrOriginal: wsxmrConsumed,
            tickLower: tickLower,
            tickUpper: tickUpper,
            createdAt: block.timestamp,
            unbondingStart: 0
        });
        directOracleLiquidityTotal += uint256(liquidity);
        _updateOracleSecurityCheckpoints();

        emit OracleLPDeposited(tokenId, msg.sender, liquidity, collateralConsumed, wsxmrConsumed);
    }

    /// @notice Begin the fixed unbonding delay. Oracle credit is removed immediately.
    function startOracleLPUnbonding(uint256 tokenId) external nonReentrant {
        OracleLPPosition storage position = oracleLPPositions[tokenId];
        if (position.owner == address(0)) revert OracleLPNotFound();
        if (position.owner != msg.sender) revert Unauthorized();
        if (position.unbondingStart != 0) revert OracleLPAlreadyUnbonding();

        position.unbondingStart = block.timestamp;
        uint256 liquidity = uint256(position.liquidity);
        directOracleLiquidityTotal = directOracleLiquidityTotal > liquidity
            ? directOracleLiquidityTotal - liquidity
            : 0;
        _updateOracleSecurityCheckpoints();

        emit OracleLPUnbondingStarted(tokenId, msg.sender, block.timestamp + ORACLE_LP_UNBONDING_SECONDS);
    }

    /// @notice Withdraw a direct oracle-liquidity position after its unbonding delay.
    function withdrawOracleLP(uint256 tokenId, uint256 deadline) external nonReentrant {
        if (block.timestamp > deadline) revert DeadlineExpired();
        OracleLPPosition storage position = oracleLPPositions[tokenId];
        if (position.owner == address(0)) revert OracleLPNotFound();
        if (position.owner != msg.sender) revert Unauthorized();
        if (position.unbondingStart == 0) revert OracleLPNotUnbonding();
        if (block.timestamp < position.unbondingStart + ORACLE_LP_UNBONDING_SECONDS) {
            revert OracleLPUnbondingNotElapsed();
        }

        uint128 liquidity = position.liquidity;
        address owner = position.owner;
        delete oracleLPPositions[tokenId];

        (uint256 collOut, uint256 wsxmrOut) =
            IwsXmrLiquidityRouter(liquidityRouter).drainPosition(tokenId, uint16(DEFAULT_COLP_SLIPPAGE_BPS));

        if (collOut > 0) {
            pendingReturns[owner][collateralToken] += collOut;
            emit ReturnQueued(owner, collateralToken, collOut);
        }
        if (wsxmrOut > 0) {
            pendingReturns[owner][wsxmrToken] += wsxmrOut;
            emit ReturnQueued(owner, wsxmrToken, wsxmrOut);
        }

        emit OracleLPWithdrawn(tokenId, owner, liquidity, collOut, wsxmrOut);
    }

    /// @notice Collect accrued pool fees to the recorded owner without disturbing liquidity.
    function collectOracleLPFees(uint256 tokenId) external nonReentrant {
        OracleLPPosition storage position = oracleLPPositions[tokenId];
        if (position.owner == address(0)) revert OracleLPNotFound();
        if (position.owner != msg.sender) revert Unauthorized();

        (uint256 collFees, uint256 wsxmrFees) = IwsXmrLiquidityRouter(liquidityRouter).collectFees(tokenId);
        if (collFees > 0) {
            pendingReturns[msg.sender][collateralToken] += collFees;
            emit ReturnQueued(msg.sender, collateralToken, collFees);
        }
        if (wsxmrFees > 0) {
            pendingReturns[msg.sender][wsxmrToken] += wsxmrFees;
            emit ReturnQueued(msg.sender, wsxmrToken, wsxmrFees);
        }
        emit OracleLPFeesCollected(tokenId, msg.sender, collFees, wsxmrFees);
    }

    /// @notice Inspect direct oracle-liquidity position metadata.
    function getOracleLPPosition(uint256 tokenId) external view returns (OracleLPPosition memory) {
        return oracleLPPositions[tokenId];
    }

    /// @notice Returns all function selectors implemented by this facet.
    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = this.depositOracleLP.selector;
        sels[1] = this.startOracleLPUnbonding.selector;
        sels[2] = this.withdrawOracleLP.selector;
        sels[3] = this.getOracleLPPosition.selector;
        sels[4] = this.collectOracleLPFees.selector;
        return sels;
    }
}
