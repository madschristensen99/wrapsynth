// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {wsXmrStorage} from "../core/wsXmrStorage.sol";

/// @notice Mint read-only views split from MintFacet for EIP-170 size headroom.
contract MintViewFacet is wsXmrStorage {
    constructor(address _wsxmrToken, address _verifierProxy, uint256 _minThreshold, uint256 _kickBondMin)
        wsXmrStorage(_wsxmrToken, _verifierProxy, _minThreshold, _kickBondMin)
    {}

    function getMintRequest(bytes32 requestId) external view returns (MintRequest memory) {
        return mintRequests[requestId];
    }

    function getUserMintRequests(address user) external view returns (bytes32[] memory) {
        return userMintRequests[user];
    }

    function getVaultPendingMints(address lpVault) external view returns (bytes32[] memory) {
        bytes32[] storage vaultReqs = vaultMintRequests[lpVault];
        uint256 count;

        for (uint256 i = 0; i < vaultReqs.length; i++) {
            MintRequest storage req = mintRequests[vaultReqs[i]];
            if (
                req.status == MintStatus.PENDING || req.status == MintStatus.KEY_PROVIDED
                    || req.status == MintStatus.READY || req.status == MintStatus.SECRET_REVEALED
                    || req.status == MintStatus.EXPIRED_READY || req.status == MintStatus.KEY_CANCELLED
            ) {
                count++;
            }
        }

        bytes32[] memory result = new bytes32[](count);
        uint256 index;
        for (uint256 i = 0; i < vaultReqs.length; i++) {
            MintRequest storage req = mintRequests[vaultReqs[i]];
            if (
                req.status == MintStatus.PENDING || req.status == MintStatus.KEY_PROVIDED
                    || req.status == MintStatus.READY || req.status == MintStatus.SECRET_REVEALED
                    || req.status == MintStatus.EXPIRED_READY || req.status == MintStatus.KEY_CANCELLED
            ) {
                result[index] = vaultReqs[i];
                index++;
            }
        }
        return result;
    }

    function calculateWsxmrAmount(uint256 xmrAmount) external pure returns (uint256 wsxmrAmount) {
        return xmrAmount / XMR_TO_WSXMR_DIVISOR;
    }

    function calculateMintFee(address lpVault, uint256 wsxmrAmount) external view returns (uint256 feeAmount) {
        Vault memory vault = _vaults[lpVault];
        return (wsxmrAmount * vault.mintFeeBps) / BPS_DENOMINATOR;
    }

    function selectors() external pure returns (bytes4[] memory) {
        bytes4[] memory sels = new bytes4[](5);
        sels[0] = this.getMintRequest.selector;
        sels[1] = this.getUserMintRequests.selector;
        sels[2] = this.getVaultPendingMints.selector;
        sels[3] = this.calculateWsxmrAmount.selector;
        sels[4] = this.calculateMintFee.selector;
        return sels;
    }
}
