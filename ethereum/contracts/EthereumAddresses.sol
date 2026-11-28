// SPDX-License-Identifier: LGPLv3
pragma solidity ^0.8.28;

/**
 * @title EthereumAddresses
 * @notice Ethereum mainnet (ChainID 1) contract addresses
 */
library EthereumAddresses {
    // ========== COLLATERAL ==========

    /// @notice Dai Stablecoin — MakerDAO collateral-backed USD stablecoin.
    ///         18 decimals. Non-upgradeable ERC-20; held raw by the hub.
    address public constant DAI = 0x6B175474E89094C44Da98b954EedeAC495271d0F;

    /// @notice Native USDC on Ethereum mainnet (6 decimals)
    address public constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;

    /// @notice Canonical WETH on Ethereum mainnet
    address public constant WETH = 0xC02aaA39b223Fe8D0A3E5C4F27EAD9083c756cc2;

    // ========== UNISWAP V3 (canonical Ethereum mainnet deployment) ==========

    /// @notice Uniswap V3 factory
    address public constant UNI_V3_FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;

    /// @notice Uniswap V3 NonfungiblePositionManager
    address public constant UNI_V3_POSITION_MANAGER = 0xC36442b4a4522E871399CD717aBDD847Ab11FE88;

    /// @notice Uniswap SwapRouter02 — exactInputSingle uses the 7-field
    ///         no-deadline struct (deadline rides in multicall), matching
    ///         the repo's ISwapRouter interface.
    address public constant UNI_SWAP_ROUTER = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;

    /// @notice Uniswap V3 QuoterV2
    address public constant UNI_V3_QUOTER_V2 = 0x61fFE014bA17989E743c5F6cB21bF9697530B21e;

    // ========== PROTOCOL PARAMS ==========

    /// @notice UniV3 fee tier for the wsXMR/DAI co-LP pool (0.05%, spacing 10)
    uint24 public constant WSXMR_POOL_FEE = 500;
    int24 public constant WSXMR_TICK_SPACING = 10;
}
