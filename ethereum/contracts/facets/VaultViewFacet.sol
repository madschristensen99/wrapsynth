// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {wsXmrStorage} from "../core/wsXmrStorage.sol";

/// @notice Read-only vault views split from VaultFacet to keep every deployed
///         facet below the EIP-170 runtime-size limit. Selector routing makes
///         this separation invisible to hub callers.
contract VaultViewFacet is wsXmrStorage {
    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    function getVault(address lpAddress) external view returns (Vault memory) {
        return _vaults[lpAddress];
    }

    function getVaultHealth(address lpAddress) external view returns (uint256 ratio) {
        Vault memory vault = _vaults[lpAddress];
        uint256 obligations = _totalObligations(vault);
        uint256 backing =
            _freeCollateral(vault) + _conservativeCoLPBackingCredit(vault, obligations, _coverageThreshold(vault));
        return _coverageRatio(backing, obligations, _coverageThreshold(vault));
    }

    /// @notice Asset-leg co-LP backing health, exposed under a fresh selector.
    /// @dev The hub implements legacy getVaultHealth directly, so that legacy
    ///      selector can never reach this facet on upgraded deployments. V2 is
    ///      the authoritative view for the upgraded asset-leg accounting.
    function getVaultHealthV2(address lpAddress) external view returns (uint256 ratio) {
        Vault memory vault = _vaults[lpAddress];
        uint256 obligations = _totalObligations(vault);
        uint256 backing =
            _freeCollateral(vault) + _conservativeCoLPBackingCredit(vault, obligations, _coverageThreshold(vault));
        return _coverageRatio(backing, obligations, _coverageThreshold(vault));
    }

    /// @notice Asset-leg liquidation check, exposed under a fresh selector because
    ///         legacy isVaultLiquidatable is implemented directly on the hub and
    ///         cannot be selector-upgraded in place.
    function isVaultLiquidatableV2(address lpAddress) external view returns (bool) {
        EndogenousRisk memory risk = _endogenousRisk();
        if (!risk.liquidationActive) return false;
        Vault memory vault = _vaults[lpAddress];
        uint256 obligations = _totalObligations(vault);
        if (obligations == 0) return false;
        return !_marketLiquidationCoverageOk(vault, obligations, risk.liquidationThreshold);
    }

    function getVaultDebt(address lpAddress) external view returns (uint256) {
        return _denormalizeDebt(_vaults[lpAddress].normalizedDebt);
    }

    function getTotalObligations(address lpAddress) external view returns (uint256) {
        return _totalObligations(_vaults[lpAddress]);
    }

    function getMintCapacity(address lpVault) external view returns (uint256 maxWsxmrAmount) {
        Vault memory vault = _vaults[lpVault];
        if (!vault.active || vaultFrozen[lpVault] || vaultKicks[lpVault].active) return 0;
        uint256 threshold = _coverageThreshold(vault);
        if (threshold < minThreshold) return 0;

        uint256 freeCollateral = _freeCollateral(vault);
        if (freeCollateral == 0) return 0;

        uint256 obligations = _totalObligations(vault);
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

    function getMaxVaultCollateral() external view returns (uint256 maxCollateral) {
        for (uint256 i = 0; i < vaultList.length; i++) {
            Vault memory vault = _vaults[vaultList[i]];
            if (vault.active && vault.collateralShares > maxCollateral) {
                maxCollateral = vault.collateralShares;
            }
        }
    }

    function getVaultCount() external view returns (uint256) {
        return activeVaultCount;
    }

    function getVaultAtIndex(uint256 index) external view returns (address) {
        return vaultList[index];
    }

    function getPendingReturns(address user, address token) external view returns (uint256) {
        return pendingReturns[user][token];
    }

    function hasActiveVault(address lpAddress) external view returns (bool) {
        return _vaults[lpAddress].active;
    }

    function isMinterWhitelisted(address vault, address minter) external view returns (bool) {
        return whitelistedMinters[vault][minter];
    }

    function calculateCollateralRatio(uint256 collateralAmount, uint256 debtAmount, uint256 threshold)
        external
        pure
        returns (uint256)
    {
        return _coverageRatio(collateralAmount, debtAmount, threshold);
    }

    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](14);
        sels[0] = this.getVault.selector;
        sels[1] = this.getVaultHealth.selector;
        sels[2] = this.getVaultDebt.selector;
        sels[3] = this.getVaultCount.selector;
        sels[4] = this.getVaultAtIndex.selector;
        sels[5] = this.getPendingReturns.selector;
        sels[6] = this.hasActiveVault.selector;
        sels[7] = this.isMinterWhitelisted.selector;
        sels[8] = this.getMaxVaultCollateral.selector;
        sels[9] = this.calculateCollateralRatio.selector;
        sels[10] = this.getTotalObligations.selector;
        sels[11] = this.getMintCapacity.selector;
        sels[12] = this.getVaultHealthV2.selector;
        sels[13] = this.isVaultLiquidatableV2.selector;
        return sels;
    }

    function _coverageRatio(uint256 collateralNorm, uint256 wsxmrDebt, uint256 threshold)
        internal
        pure
        returns (uint256)
    {
        if (wsxmrDebt == 0) return type(uint256).max;
        uint256 required = _requiredCollateral(wsxmrDebt, threshold);
        if (required == 0) return type(uint256).max;
        return (collateralNorm * RATIO_PRECISION) / required;
    }
}
