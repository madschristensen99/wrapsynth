// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import "forge-std/Script.sol";
import "../contracts/core/wsXmrHub.sol";
import "../contracts/facets/VaultFacet.sol";
import "../contracts/facets/MintFacet.sol";
import "../contracts/facets/BurnFacet.sol";
import "../contracts/facets/BurnSettlementFacet.sol";
import "../contracts/facets/LiquidationAuctionFacet.sol";
import "../contracts/facets/CoLPFacet.sol";
import "../contracts/wsXMR.sol";
import "./VanityWsxmrDeployer.sol";
import "../contracts/router/wsXMRLiquidityRouter.sol";
import "../contracts/interfaces/external/IUniswapV3Factory.sol";
import "../contracts/interfaces/external/IUniswapV3Pool.sol";
import "../contracts/BaseAddresses.sol";

/**
 * @title DeployBase
 * @notice Deploys the endogenous-CDP WrapSynth stack on Base with cbBTC
 *         held raw as vault collateral.
 *
 * Security model:
 *   - No trusted third-party oracle is read by protocol execution.
 *   - Atomic mint/burn completion and refund paths are cryptographically enforced.
 *   - Collateral risk is gated by the deployment's own cbBTC/wsXMR Uniswap V3
 *     multi-window TWAP once time-weighted total liquidity is sufficient. Protocol co-LP depth is trusted/circular and counts toward activation.
 *   - The TWAP never sets a collateral seizure price. It can only gate minting
 *     and trigger liquidation; Dutch auctions remain the execution-price
 *     discovery mechanism.
 *   - Before endogenous activation, minting falls back to a conservative static
 *     deployment floor. That floor is immutable, so it must not be dust.
 *
 * Off-chain market prices fetched in this script are deploy-time inputs only:
 * they seed the initial AMM tick and derive the anti-dust static floor when
 * MIN_THRESHOLD is not explicitly supplied.
 */
contract DeployBase is VanityWsxmrDeployer {
    address constant VERIFIER = address(0);

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);

        // Deployment floors (normalized collateral units, 18-dec). A zero
        // MIN_THRESHOLD means derive an anti-dust floor at 150% of the deploy-time
        // XMR/cbBTC ratio below. Set it explicitly for production parameter control.
        uint256 minThreshold = vm.envOr("MIN_THRESHOLD", uint256(0));
        uint256 kickBondMin = vm.envOr("KICK_BOND_MIN", uint256(0));

        console.log("============================================================");
        console.log("Starting Base Deployment (endogenous CDP, cbBTC collateral)");
        console.log("============================================================");
        console.log("Deployer:", deployer);
        console.log("Balance:", deployer.balance / 1e18, "ETH");
        console.log("");

        // Fixed XMR input for POOL INIT / static-floor derivation only — never consensus.
        // The pool must still acquire real trading history before endogenous activation.
        uint256 xmrPrice = vm.envOr("XMR_INITIAL_PRICE_USD", uint256(420)) * 1e18;
        console.log("XMR initial price input (pool init/static floor only):", xmrPrice / 1e18, "USD");

        string[] memory inputs = new string[](3);
        inputs[0] = "bash";
        inputs[1] = "-c";
        bytes memory res;
        inputs[2] =
            "curl -s 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd' | jq -r '.bitcoin.usd | floor | tostring'";
        res = vm.ffi(inputs);
        uint256 cbbtcPrice = vm.parseUint(_trim(string(res))) * 1e18;
        console.log("Fetched cbBTC price (pool init/static floor only):", cbbtcPrice / 1e18, "USD");

        if (minThreshold == 0) {
            uint256 spotCollateralPerWsxmr = (xmrPrice * 1e18) / cbbtcPrice;
            minThreshold = (spotCollateralPerWsxmr * 150 + 99) / 100;
            console.log("MIN_THRESHOLD auto-derived at 150% of deploy-time spot:", minThreshold);
        } else {
            console.log("MIN_THRESHOLD explicitly configured:", minThreshold);
        }
        require(minThreshold > 0, "MIN_THRESHOLD must be non-zero");
        if (kickBondMin == 0) {
            // Use roughly $50 of collateral as the absolute anti-spam bond floor.
            // The percentage bond dominates for meaningful vaults; this only
            // prevents dust-sized vaults from being griefed for free.
            kickBondMin = (50e18 * 1e18) / cbbtcPrice;
            console.log("KICK_BOND_MIN auto-derived at approximately 50 USD:", kickBondMin);
        } else {
            console.log("KICK_BOND_MIN explicitly configured:", kickBondMin);
        }
        require(kickBondMin > 0, "KICK_BOND_MIN must be non-zero");
        console.log("");

        vm.startBroadcast(deployerPrivateKey);

        console.log("============================================================");
        console.log("STEP 1: Deploying wsXMR Token");
        console.log("============================================================");
        wsXMR wsxmr = _deployVanityWsxmr(deployer);
        console.log("");

        console.log("============================================================");
        console.log("STEP 2: Deploying wsXmrHub");
        console.log("============================================================");
        wsXmrHub hub = new wsXmrHub(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("wsXmrHub deployed to:", address(hub));
        console.log("");

        console.log("============================================================");
        console.log("STEP 3: Deploying Facets");
        console.log("============================================================");

        VaultFacet vaultFacet = new VaultFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("VaultFacet deployed to:", address(vaultFacet));

        MintFacet mintFacet = new MintFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("MintFacet deployed to:", address(mintFacet));

        BurnFacet burnFacet = new BurnFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("BurnFacet deployed to:", address(burnFacet));

        BurnSettlementFacet burnSettlementFacet = new BurnSettlementFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("BurnSettlementFacet deployed to:", address(burnSettlementFacet));

        LiquidationAuctionFacet liquidationAuctionFacet =
            new LiquidationAuctionFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("LiquidationAuctionFacet deployed to:", address(liquidationAuctionFacet));

        CoLPFacet coLPFacet = new CoLPFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("CoLPFacet deployed to:", address(coLPFacet));
        console.log("");

        console.log("============================================================");
        console.log("STEP 4: Registering Facets with Hub");
        console.log("============================================================");
        hub.registerFacets(
            address(vaultFacet),
            address(mintFacet),
            address(burnFacet),
            address(liquidationAuctionFacet),
            address(coLPFacet)
        );
        hub.addFacet(address(burnSettlementFacet));
        console.log("All facets registered");
        console.log("");

        console.log("============================================================");
        console.log("STEP 5: Setting Hub as wsXMR Minter + collateral token");
        console.log("============================================================");
        wsxmr.setHub(address(hub));
        console.log("Hub set as wsXMR minter");

        // Collateral is raw cbBTC — no share adapter, no yield layer.
        // collateralScale is derived from the token's decimals (8 → 1e10).
        hub.setExternalAddresses(BaseAddresses.CBBTC);
        console.log("External addresses set (raw cbBTC)");
        console.log("");

        console.log("============================================================");
        console.log("STEP 6: Creating/Checking wsXMR/cbBTC Uniswap V3 Pool");
        console.log("============================================================");
        address token0 = BaseAddresses.CBBTC < address(wsxmr) ? BaseAddresses.CBBTC : address(wsxmr);
        address token1 = BaseAddresses.CBBTC < address(wsxmr) ? address(wsxmr) : BaseAddresses.CBBTC;
        address pool =
            IUniswapV3Factory(BaseAddresses.UNI_V3_FACTORY).getPool(token0, token1, BaseAddresses.WSXMR_POOL_FEE);

        if (pool == address(0)) {
            console.log("Creating Uniswap V3 pool (fee 500)...");
            pool = IUniswapV3Factory(BaseAddresses.UNI_V3_FACTORY)
                .createPool(token0, token1, BaseAddresses.WSXMR_POOL_FEE);
            console.log("Pool created:", pool);
        } else {
            console.log("Pool already exists:", pool);
        }
        console.log("");

        console.log("============================================================");
        console.log("STEP 7: Deploying Liquidity Router");
        console.log("============================================================");
        wsXMRLiquidityRouter router = new wsXMRLiquidityRouter(
            address(hub),
            BaseAddresses.UNI_V3_POSITION_MANAGER,
            BaseAddresses.CBBTC, // router's "sDAI" quote token is cbBTC on Base
            address(wsxmr),
            pool
        );
        console.log("Router deployed to:", address(router));
        console.log("");

        console.log("============================================================");
        console.log("STEP 8: Registering Router + initializing pool");
        console.log("============================================================");
        hub.setLiquidityRouter(address(router));
        console.log("Router registered with hub");

        // Initialize pool at the fetched spot price — pool.initialize is
        // permissionless. This is a deploy-time AMM seed, not consensus.
        (bool success, bytes memory data) = pool.call(abi.encodeWithSignature("slot0()"));
        if (success && data.length >= 32) {
            uint160 sqrtPriceX96 = abi.decode(data, (uint160));
            if (sqrtPriceX96 == 0) {
                console.log("Initializing pool at initial price inputs...");
                bool cbbtcIsToken0 = BaseAddresses.CBBTC < address(wsxmr);
                uint160 targetSqrtPriceX96 = _priceToSqrtPriceX96(xmrPrice, cbbtcPrice, cbbtcIsToken0);
                (bool ok,) = pool.call(abi.encodeWithSignature("initialize(uint160)", targetSqrtPriceX96));
                require(ok, "Pool initialization failed");
                console.log("Pool initialized");
            } else {
                console.log("Pool already initialized");
            }
        }

        IUniswapV3Pool(pool).increaseObservationCardinalityNext(1024);
        console.log("Observation cardinality bumped to 1024");

        // Endogenous market-risk engine. The configured floor is immutable after
        // deployer lock. Zero permanently disables market-priced enforcement, so it
        // is accepted only when ALLOW_ENDOGENOUS_DISABLED=true is explicit.
        uint256 endogenousMinLiquidity = vm.envOr("ENDOGENOUS_MIN_LIQUIDITY", uint256(0));
        bool allowEndogenousDisabled = vm.envOr("ALLOW_ENDOGENOUS_DISABLED", false);
        require(endogenousMinLiquidity > 0 || allowEndogenousDisabled, "ENDOGENOUS_MIN_LIQUIDITY required");
        hub.setEndogenousRiskConfig(pool, endogenousMinLiquidity);
        uint256 endogenousMinDepthValue = vm.envOr("ENDOGENOUS_MIN_DEPTH_VALUE", uint256(0));
        if (endogenousMinDepthValue > 0) {
            hub.setEndogenousMinDepthValue(endogenousMinDepthValue);
            console.log("Endogenous minimum depth value:", endogenousMinDepthValue);
        }
        console.log("Endogenous risk pool configured:", pool);
        console.log("Endogenous minimum liquidity:", endogenousMinLiquidity);
        console.log("");

        console.log("============================================================");
        console.log("STEP 9: Locking Deployer Powers (IRREVERSIBLE)");
        console.log("============================================================");
        wsxmr.lockHub();
        hub.lockDeployer();
        console.log("wsXMR.hubLocked():", wsxmr.hubLocked());
        console.log("wsXmrHub.deployerOperationsLocked():", hub.deployerOperationsLocked());
        console.log("Deployer powers permanently locked.");
        console.log("");

        vm.stopBroadcast();

        console.log("============================================================");
        console.log("DEPLOYMENT SUMMARY");
        console.log("============================================================");
        console.log("Network: Base (ChainID: 8453)");
        console.log("Deployer:", deployer);
        console.log("");
        console.log("Core Contracts:");
        console.log("  wsXMR:            ", address(wsxmr));
        console.log("  wsXmrHub:         ", address(hub));
        console.log("  LiquidityRouter:  ", address(router));
        console.log("");
        console.log("Facets:");
        console.log("  VaultFacet:       ", address(vaultFacet));
        console.log("  MintFacet:        ", address(mintFacet));
        console.log("  BurnFacet:        ", address(burnFacet));
        console.log("  BurnSettlementFacet: ", address(burnSettlementFacet));
        console.log("  LiquidationAuction:", address(liquidationAuctionFacet));
        console.log("  CoLPFacet:        ", address(coLPFacet));
        console.log("");
        console.log("External Contracts:");
        console.log("  cbBTC:            ", BaseAddresses.CBBTC);
        console.log("  wsXMR/cbBTC pool: ", pool);
        console.log("============================================================");
        console.log("");
        console.log("Next steps:");
        console.log("1. Verify contracts on BaseScan");
        console.log("2. Update frontend configuration with deployment.base.json");
        console.log("3. Configure LP server with deployed addresses");
        console.log("4. Seed external wsXMR/cbBTC liquidity and monitor endogenous activation");
    }

    /// @dev sqrtPriceX96 for token1/token0 where the pair is cbBTC/wsXMR.
    ///      Both tokens are 8-decimal so the raw price ratio equals the
    ///      whole-token ratio: 1 wsXMR = xmrPrice/cbbtcPrice cbBTC.
    function _priceToSqrtPriceX96(uint256 xmrPrice, uint256 cbbtcPrice, bool cbbtcIsToken0)
        internal
        pure
        returns (uint160)
    {
        uint256 sqrtXmrPrice = _sqrt(xmrPrice);
        uint256 sqrtCbbtcPrice = _sqrt(cbbtcPrice);
        uint256 sqrtPriceX96;

        if (cbbtcIsToken0) {
            sqrtPriceX96 = (sqrtCbbtcPrice * (1 << 96)) / sqrtXmrPrice;
        } else {
            sqrtPriceX96 = (sqrtXmrPrice * (1 << 96)) / sqrtCbbtcPrice;
        }

        return uint160(sqrtPriceX96);
    }

    function _sqrt(uint256 x) internal pure returns (uint256 y) {
        uint256 z = (x + 1) / 2;
        y = x;
        while (z < y) {
            y = z;
            z = (x / z + z) / 2;
        }
    }

    function _trim(string memory s) internal pure returns (string memory) {
        bytes memory sb = bytes(s);
        uint256 end = sb.length;
        while (end > 0 && (sb[end - 1] == "\n" || sb[end - 1] == "\r" || sb[end - 1] == " ")) {
            end--;
        }
        bytes memory out = new bytes(end);
        for (uint256 i = 0; i < end; i++) {
            out[i] = sb[i];
        }
        return string(out);
    }
}
