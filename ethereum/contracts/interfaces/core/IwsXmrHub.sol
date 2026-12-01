// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

/**
 * @title IwsXmrHub
 * @notice Central coordinator and state owner for the wsXMR system
 * @dev Holds all state, delegates logic to facets, controls token operations
 */
interface IwsXmrHub {
    // ========== STRUCTS ==========
    
    struct GlobalState {
        address wsxmrToken;
        address liquidityRouter;
        address deployer;
        uint256 globalTotalDebt;
        uint256 globalDebtIndex;
        uint256 globalBadDebt;
        uint256 globalPendingBurnDebt;
        uint256 requestNonce;
        uint256 vaultCount;
    }

    // ========== EVENTS ==========

    event FacetsRegistered(
        address vaultFacet,
        address mintFacet,
        address burnFacet,
        address liquidationAuctionFacet,
        address coLPFacet
    );
    event LiquidityRouterSet(address router);
    event LiquidityRouterMigrated(address indexed oldRouter, address indexed newRouter);
    event FacetAdded(address indexed facet);
    
    // ========== ERRORS ==========
    
    error Unauthorized();
    error ZeroAddress();
    error AlreadyInitialized();
    error ReentrancyGuard();
    
    // ========== INITIALIZATION ==========
    
    /// @notice Register all facet contracts (one-time setup)
    /// @param vaultFacet Address of VaultFacet
    /// @param mintFacet Address of MintFacet
    /// @param burnFacet Address of BurnFacet
    /// @param liquidationAuctionFacet Address of LiquidationAuctionFacet
    /// @param coLPFacet Address of CoLPFacet
    function registerFacets(
        address vaultFacet,
        address mintFacet,
        address burnFacet,
        address liquidationAuctionFacet,
        address coLPFacet
    ) external;

    /// @notice Register an additional facet after the five core facets
    /// @dev Marks the facet trusted and routes every selector it reports
    /// @param facet Address of the facet contract to add
    function addFacet(address facet) external;

    /// @notice Set the liquidity router address (one-time setup)
    /// @param router Address of wsXmrLiquidityRouter
    function setLiquidityRouter(address router) external;
    function setBootstrapDebtCaps(uint256 globalDebtCap, uint256 vaultDebtCap) external;
    function pokeOracleSecurity() external;
    function setOracleSecurityModel(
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
    ) external;
    function getOracleSecurityModel()
        external
        view
        returns (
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
    
    // ========== FACET OPERATIONS ==========
    
    /// @notice Mint wsXMR tokens (only callable by facets)
    /// @param to Recipient address
    /// @param amount Amount to mint
    function mintTokens(address to, uint256 amount) external;
    
    /// @notice Burn wsXMR tokens (only callable by facets)
    /// @param from Address to burn from
    /// @param amount Amount to burn
    function burnTokens(address from, uint256 amount) external;
    
    /// @notice Transfer ERC20 held by hub (only callable by facets)
    /// @param token Token address
    /// @param to Recipient
    /// @param amount Amount to transfer
    function transferAsset(address token, address to, uint256 amount) external;
    
    /// @notice Approve ERC20 spending (only callable by facets)
    /// @param token Token address
    /// @param spender Approved spender
    /// @param amount Approval amount
    function approveAsset(address token, address spender, uint256 amount) external;
    
    // ========== REENTRANCY GUARDS ==========
    
    /// @notice Enter reentrancy guard (only callable by facets)
    function enterNonReentrant() external;
    
    /// @notice Exit reentrancy guard (only callable by facets)
    function exitNonReentrant() external;
    
    // ========== VIEW FUNCTIONS ==========
    
    // Note: The following view functions are auto-generated from public state variables in wsXmrStorage:
    // - wsxmrToken() returns (address)
    // - deployer() returns (address)
    // - verifierProxy() returns (address)
    // - liquidityRouter() returns (address)
    // - vaultFacet() returns (address)
    // - mintFacet() returns (address)
    // - burnFacet() returns (address)
    // - liquidationFacet() returns (address)
    // - yieldFacet() returns (address)
    // - oracleFacet() returns (address)
    // - facets(address) returns (bool)
    // - vaults(address) returns (Vault memory)
    // - mintRequests(bytes32) returns (MintRequest memory)
    // - burnRequests(bytes32) returns (BurnRequest memory)
    // - pendingReturns(address, address) returns (uint256)
    // - lpPublicKeys(bytes32) returns (bytes32)
    // - globalTotalDebt() returns (uint256)
    // - globalDebtIndex() returns (uint256)
    // - collateralToken() returns (address)
    // - collateralScale() returns (uint256)
    // - minThreshold() returns (uint256)
    // - kickBondMin() returns (uint256)
    // - vaultKicks(address) returns (Kick memory)
    // - vaultFrozen(address) returns (bool)
    // - getVaultCount() returns (uint256)
    // - getActualDebt(uint256) returns (uint256)
    // - MAX_VAULT_COUNT() returns (uint256)
}
