// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

import {IErrors} from "../IErrors.sol";
import {wsXmrStorage} from "../../core/wsXmrStorage.sol";

/**
 * @title ICoLPFacet
 * @notice Interface for co-LP (co-liquidity-provision) operations
 * @dev Co-LP lives on its own facet to keep VaultFacet under the EIP-170
 *      contract size limit. Selectors are unchanged — the hub routes them
 *      to this facet instead of VaultFacet.
 */
interface ICoLPFacet is IErrors {
    // ========== EVENTS ==========

    event CoLPDeployed(
        address indexed vault,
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
    event CoLPRangePreferenceUpdated(address indexed vault, uint16 maxRangeBps);
    event CoLPFeesCollected(uint256 indexed tokenId, uint256 collFees, uint256 wsxmrFees);
    event CoLPRequested(
        bytes32 indexed requestId,
        address indexed vault,
        address indexed user,
        uint256 wsxmrAmount,
        uint256 deadline
    );
    event CoLPFulfilled(bytes32 indexed requestId, uint256 indexed tokenId);
    event CoLPCancelled(bytes32 indexed requestId, address indexed user, uint256 wsxmrAmount);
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

    // ========== CO-LP OPERATIONS ==========

    /// @notice Set the LP's preferred max range width for co-LP positions
    /// @param newMaxBps Range width in basis points (1000-10000)
    function setMaxCoLPRange(uint16 newMaxBps) external;

    /// @notice Exact raw collateral leg matching `wsxmrAmount` at a reference tick.
    function getCoLPQuoteCollateralAmount(uint256 wsxmrAmount, int24 referenceTick) external view returns (uint256);

    /// @notice LP opens a self-owned co-LP position by pairing wsXMR against its vault's idle collateral.
    /// @param lpVault LP vault address
    /// @param wsxmrAmount Amount of wsXMR to contribute
    /// @param collateralAmount Raw collateral the vault deploys
    /// @param deadline Transaction deadline
    /// @return tokenId V3 NFT token ID
    function userOpenCoLP(
        address lpVault,
        uint256 wsxmrAmount,
        uint256 collateralAmount,
        uint256 deadline
    ) external returns (uint256 tokenId);

    /// @notice LP opens a full-range oracle-eligible co-LP position subject to unbonding.
    function userOpenOracleCoLP(
        address lpVault,
        uint256 wsxmrAmount,
        uint256 collateralAmount,
        uint256 deadline
    ) external returns (uint256 tokenId);

    /// @notice User escrows wsXMR on-chain to request a co-LP position with `lpVault`.
    function requestCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline)
        external
        returns (bytes32 requestId);

    /// @notice User escrows wsXMR to request a full-range oracle-eligible co-LP position.
    function requestOracleCoLP(address lpVault, uint256 wsxmrAmount, uint256 deadline)
        external
        returns (bytes32 requestId);

    /// @notice LP fulfills an active `CoLPRequest` on-chain at a bounded reference tick.
    function fulfillCoLP(bytes32 requestId, uint256 collateralAmount, int24 referenceTick)
        external
        returns (uint256 tokenId);

    /// @notice Cancel an unfulfilled `CoLPRequest` and refund escrowed wsXMR to the user.
    function cancelCoLPRequest(bytes32 requestId) external;

    /// @notice Inspect an on-chain co-LP request.
    function getCoLPRequest(bytes32 requestId) external view returns (wsXmrStorage.CoLPRequest memory);

    /// @notice Collect accumulated fees from a co-LP position
    /// @param tokenId V3 NFT token ID
    function collectCoLPFees(uint256 tokenId) external;

    /// @notice Either LP or user closes a co-LP position
    /// @param tokenId V3 NFT token ID
    /// @param deadline Transaction deadline
    function unwindCoLP(uint256 tokenId, uint256 deadline) external;

    /// @notice Begin the unbonding delay for an oracle-eligible co-LP position.
    function startCoLPOracleUnbonding(uint256 tokenId) external;

    /// @notice Rebalance a position when out of range; callable only by the LP or position user
    /// @param tokenId V3 NFT token ID
    /// @param newRangeBps New range width in basis points
    /// @param deadline Transaction deadline
    function rebalanceCoLP(uint256 tokenId, uint16 newRangeBps, uint256 deadline) external;

    /// @notice Get max wsXMR a vault can accept for co-LP
    /// @param lpVault LP vault address
    /// @return maxWsxmrAcceptable Maximum wsXMR the vault can pair
    function getCoLPCapacity(address lpVault) external view returns (uint256 maxWsxmrAcceptable);

    /// @notice Get position metadata for a co-LP position
    /// @param tokenId V3 NFT token ID
    function getPositionMetadata(uint256 tokenId) external view returns (wsXmrStorage.PositionMetadata memory);

    /// @notice Get the live co-LP position token IDs for a user
    /// @param user User address
    function getUserPositions(address user) external view returns (uint256[] memory);

}
