// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {wsXmrStorage} from "../core/wsXmrStorage.sol";
import {IErrors} from "../interfaces/IErrors.sol";

/// @notice Bonded-kick initiation and reauction lifecycle, split from auction
///         execution for EIP-170 size headroom.
contract LiquidationKickFacet is wsXmrStorage {
    using SafeERC20 for IERC20;

    error ReentrancyGuard();

    event KickStarted(address indexed vault, address indexed kicker, uint256 bond, uint256 auctionEnd);
    event ReauctionStarted(address indexed vault, address indexed kicker, uint256 bond, uint256 auctionEnd);

    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    /**
     * @notice Kick a vault — post a bond and open the grace window.
     * @dev Permissionless. When endogenous pricing is active, the vault must
     *      objectively fail market-priced liquidation coverage; in fallback mode
     *      the bonded challenge remains open without a solvency proof. Requires
     *      the vault be active, unfrozen, not already kicked, past cooldown, and carrying debt.
     */
    function kick(address lpVault) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        Vault storage v = _vaults[lpVault];
        if (!v.active) revert IErrors.VaultDoesNotExist();
        if (vaultFrozen[lpVault]) revert VaultIsFrozen();
        if (vaultKicks[lpVault].active) revert KickActive();
        if (block.timestamp < vaultLastKickResolved[lpVault] + KICK_COOLDOWN_BLOCKS) {
            revert KickOnCooldown();
        }
        uint256 debt = _denormalizeDebt(v.normalizedDebt);
        if (debt == 0) revert IErrors.InsufficientDebt();
        _snapshotLastGoodRisk();

        // Only FULL_ACTIVE oracle confidence may objectively justify a kick. In
        // MINT_ACTIVE/BOOTSTRAP/DEGRADED the bonded kick remains a fallback challenge,
        // not solvency proof. The vault-specific upward manipulation-cost proxy must
        // also scale with that vault's obligations so a small liquidatable vault cannot
        // be judged by security that is cheap relative to the extractable collateral.
        EndogenousRisk memory risk = _endogenousRisk();
        if (risk.liquidationActive) {
            uint256 obligations = debt + v.pendingDebt + v.interLPPayableTotal;
            uint256 medianPrice = _median3(risk.shortPrice, risk.mediumPrice, risk.longPrice);
            uint256 vaultDebtValue = (obligations * medianPrice) / WSXMR_DECIMALS;
            uint256 vaultSecurityRequirement = (vaultDebtValue * VAULT_SECURITY_MULTIPLE_BPS) / BPS_DENOMINATOR;

            // A manipulated auction against a healthy vault can extract equity beyond
            // the debt payment. Use face-value backing here deliberately: conservative
            // unwind backing is appropriate for proving insolvency, but underestimating
            // extractable equity would weaken the manipulation-cost requirement.
            uint256 faceBacking = v.collateralShares + v.deployedCollateral;
            uint256 excessValue = faceBacking > vaultDebtValue ? faceBacking - vaultDebtValue : 0;
            uint256 excessRequirement = (excessValue * EXCESS_SECURITY_MULTIPLE_BPS) / BPS_DENOMINATOR;
            if (excessRequirement > vaultSecurityRequirement) vaultSecurityRequirement = excessRequirement;

            uint256 minPrice = risk.shortPrice < risk.mediumPrice
                ? (risk.shortPrice < risk.longPrice ? risk.shortPrice : risk.longPrice)
                : (risk.mediumPrice < risk.longPrice ? risk.mediumPrice : risk.longPrice);
            (uint256 effectiveCollateral,) = _effectiveOracleSidesForVault(minPrice, lpVault);
            uint256 vaultUpwardSecurity =
                (effectiveCollateral * ORACLE_STRESS_SQRT_MINUS_ONE_BPS) / BPS_DENOMINATOR;
            if (vaultUpwardSecurity < vaultSecurityRequirement) revert NotLiquidatable();
            if (_marketLiquidationCoverageOk(v, obligations, risk.liquidationThreshold)) {
                revert NotLiquidatable();
            }
        }

        _startKick(lpVault, v, false);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /**
     * @notice Retry liquidation on a frozen vault — exactly once per vault.
     * @dev Clears the frozen flag and starts a fresh kick with the full
     *      grace/auction lifecycle.
     */
    function reauction(address lpVault) external {
        if (_reentrancyStatus == _ENTERED) revert ReentrancyGuard();
        _reentrancyStatus = _ENTERED;

        Vault storage v = _vaults[lpVault];
        if (!v.active) revert IErrors.VaultDoesNotExist();
        if (!vaultFrozen[lpVault]) revert IErrors.InvalidStatus();
        if (vaultReauctionUsed[lpVault]) revert NoReauctionAvailable();
        if (vaultKicks[lpVault].active) revert KickActive();
        if (block.timestamp < vaultLastKickResolved[lpVault] + KICK_COOLDOWN_BLOCKS) {
            revert KickOnCooldown();
        }
        if (_denormalizeDebt(v.normalizedDebt) == 0) revert IErrors.InsufficientDebt();

        vaultReauctionUsed[lpVault] = true;
        vaultFrozen[lpVault] = false;

        _startKick(lpVault, v, true);

        _reentrancyStatus = _NOT_ENTERED;
    }

    /// @dev Pulls the kick bond from msg.sender and records the kick.
    function _startKick(address lpVault, Vault storage v, bool isReauction) internal {
        uint256 bondNorm = (v.collateralShares * KICK_BOND_BPS) / BPS_DENOMINATOR;
        if (bondNorm < kickBondMin) bondNorm = kickBondMin;

        uint256 bondRaw = _rawFromNorm(bondNorm);
        if (bondRaw == 0) revert IErrors.InsufficientCollateral();
        uint256 bondMoved = _normFromRaw(bondRaw);

        IERC20(collateralToken).safeTransferFrom(msg.sender, address(this), bondRaw);

        uint256 obligations = _totalObligations(v);
        EndogenousRisk memory risk = _endogenousRisk();
        uint256 backingThreshold = risk.liquidationActive ? risk.liquidationThreshold : _coverageThreshold(v);
        uint256 backing = _freeCollateral(v) + _conservativeCoLPBackingCredit(v, obligations, backingThreshold);
        uint256 vaultOracleSecurity;
        if (risk.liquidationActive) {
            uint256 minPrice = risk.shortPrice < risk.mediumPrice
                ? (risk.shortPrice < risk.longPrice ? risk.shortPrice : risk.longPrice)
                : (risk.mediumPrice < risk.longPrice ? risk.mediumPrice : risk.longPrice);
            (uint256 effectiveCollateral,) = _effectiveOracleSidesForVault(minPrice, lpVault);
            vaultOracleSecurity = (effectiveCollateral * ORACLE_STRESS_SQRT_MINUS_ONE_BPS) / BPS_DENOMINATOR;
        }

        uint256 end = block.timestamp + KICK_GRACE_BLOCKS + AUCTION_OPEN_DELAY_BLOCKS + AUCTION_DURATION_BLOCKS;
        vaultKicks[lpVault] = Kick({
            kicker: msg.sender,
            bond: bondMoved,
            kickBlock: block.timestamp,
            auctionEnd: end,
            offeredCollateral: 0,
            auctionOpened: false,
            active: true,
            oracleConfidenceAtKick: risk.confidence,
            liquidationThresholdAtKick: risk.liquidationThreshold,
            oracleSecurityForVaultAtKick: vaultOracleSecurity,
            backingAtKick: backing,
            obligationsAtKick: obligations,
            filledDebt: 0
        });

        if (isReauction) {
            emit ReauctionStarted(lpVault, msg.sender, bondMoved, end);
        } else {
            emit KickStarted(lpVault, msg.sender, bondMoved, end);
        }
    }



    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](2);
        sels[0] = this.kick.selector;
        sels[1] = this.reauction.selector;
        return sels;
    }
}
