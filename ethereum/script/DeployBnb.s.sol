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
import "../contracts/facets/OracleLPFacet.sol";
import "../contracts/facets/VaultViewFacet.sol";
import "../contracts/facets/MintViewFacet.sol";
import "../contracts/facets/CoLPPositionFacet.sol";
import "../contracts/facets/CoLPRequestFacet.sol";
import "../contracts/facets/LiquidationBackstopFacet.sol";
import "../contracts/facets/LiquidationKickFacet.sol";
import "../contracts/wsXMR.sol";
import "./VanityWsxmrDeployer.sol";
import "../contracts/router/wsXMRLiquidityRouter.sol";
import "../contracts/interfaces/external/IUniswapV3Factory.sol";
import "../contracts/interfaces/external/IUniswapV3Pool.sol";
import "../contracts/BnbAddresses.sol";

/**
 * @title DeployBnb
 * @notice Deploys the endogenous-CDP WrapSynth stack on BNB Chain with QQQB
 *         held raw as vault collateral.
 *
 * Security model:
 *   - No trusted third-party oracle is read by protocol execution.
 *   - Atomic mint/burn completion and refund paths are cryptographically enforced.
 *   - Collateral risk is gated by the deployment's own QQQB/wsXMR PancakeSwap V3
 *     multi-window TWAP once raw readability liquidity, oracle-security weight, recovery,
 *     and maturity requirements pass. Circular instant-exit co-LP receives no oracle-security
 *     credit; discounted full-range co-LP and externally funded direct oracle LP are the
 *     bounded oracle-liquidity classes.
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
contract DeployBnb is VanityWsxmrDeployer {
    address constant VERIFIER = address(0);

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);

        // Deployment floors (normalized collateral units, 18-dec). A zero
        // MIN_THRESHOLD means derive an anti-dust floor at 150% of the deploy-time
        // XMR/QQQB ratio below. Set it explicitly for production parameter control.
        uint256 minThreshold = vm.envOr("MIN_THRESHOLD", uint256(0));
        uint256 kickBondMin = vm.envOr("KICK_BOND_MIN", uint256(0));

        console.log("============================================================");
        console.log("Starting BNB Deployment (endogenous CDP, QQQB collateral)");
        console.log("============================================================");
        console.log("Deployer:", deployer);
        console.log("Balance:", deployer.balance / 1e18, "BNB");
        console.log("");

        // Fixed XMR input for POOL INIT / static-floor derivation only — never consensus.
        // The pool must still acquire real trading history before endogenous activation.
        uint256 xmrPrice = vm.envOr("XMR_INITIAL_PRICE_USD", uint256(420)) * 1e18;
        console.log("XMR initial price input (pool init/static floor only):", xmrPrice / 1e18, "USD");

        string[] memory inputs = new string[](3);
        inputs[0] = "bash";
        inputs[1] = "-c";

        // QQQB is not on Coingecko — deepest PCS pool price via DexScreener.
        inputs[2] =
            "curl -s 'https://api.dexscreener.com/latest/dex/tokens/0x205812CdBed920aFf76C6580abD681a46D11efc7' | jq -r '(.pairs | sort_by(.liquidity.usd // 0) | reverse | .[0].priceUsd | tonumber | floor | tostring)'";
        bytes memory res = vm.ffi(inputs);
        uint256 qqqbPrice = vm.parseUint(_trim(string(res))) * 1e18;
        console.log("Fetched QQQB price (pool init/static floor only):", qqqbPrice / 1e18, "USD");

        if (minThreshold == 0) {
            uint256 spotCollateralPerWsxmr = (xmrPrice * 1e18) / qqqbPrice;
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
            kickBondMin = (50e18 * 1e18) / qqqbPrice;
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

        OracleLPFacet oracleLPFacet = new OracleLPFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("OracleLPFacet deployed to:", address(oracleLPFacet));

        VaultViewFacet vaultViewFacet = new VaultViewFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("VaultViewFacet deployed to:", address(vaultViewFacet));

        MintViewFacet mintViewFacet = new MintViewFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("MintViewFacet deployed to:", address(mintViewFacet));

        CoLPPositionFacet coLPPositionFacet = new CoLPPositionFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("CoLPPositionFacet deployed to:", address(coLPPositionFacet));

        CoLPRequestFacet coLPRequestFacet = new CoLPRequestFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("CoLPRequestFacet deployed to:", address(coLPRequestFacet));

        LiquidationBackstopFacet liquidationBackstopFacet =
            new LiquidationBackstopFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("LiquidationBackstopFacet deployed to:", address(liquidationBackstopFacet));

        LiquidationKickFacet liquidationKickFacet = new LiquidationKickFacet(address(wsxmr), VERIFIER, minThreshold, kickBondMin);
        console.log("LiquidationKickFacet deployed to:", address(liquidationKickFacet));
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
        hub.addFacet(address(oracleLPFacet));
        hub.addFacet(address(vaultViewFacet));
        hub.addFacet(address(mintViewFacet));
        hub.addFacet(address(coLPPositionFacet));
        hub.addFacet(address(coLPRequestFacet));
        hub.addFacet(address(liquidationBackstopFacet));
        hub.addFacet(address(liquidationKickFacet));
        console.log("All facets registered");
        console.log("");

        console.log("============================================================");
        console.log("STEP 5: Setting Hub as wsXMR Minter + collateral token");
        console.log("============================================================");
        wsxmr.setHub(address(hub));
        console.log("Hub set as wsXMR minter");

        // Collateral is raw QQQB (18-dec) — no share adapter, no yield layer.
        hub.setExternalAddresses(BnbAddresses.QQQB);
        console.log("External addresses set (raw QQQB)");
        console.log("");

        console.log("============================================================");
        console.log("STEP 6: Creating/Checking wsXMR/QQQB PancakeSwap V3 Pool");
        console.log("============================================================");
        address token0 = BnbAddresses.QQQB < address(wsxmr) ? BnbAddresses.QQQB : address(wsxmr);
        address token1 = BnbAddresses.QQQB < address(wsxmr) ? address(wsxmr) : BnbAddresses.QQQB;
        address pool =
            IUniswapV3Factory(BnbAddresses.PCS_V3_FACTORY).getPool(token0, token1, BnbAddresses.WSXMR_POOL_FEE);

        if (pool == address(0)) {
            console.log("Creating PancakeSwap V3 pool (fee 500)...");
            pool =
                IUniswapV3Factory(BnbAddresses.PCS_V3_FACTORY).createPool(token0, token1, BnbAddresses.WSXMR_POOL_FEE);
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
            BnbAddresses.PCS_V3_POSITION_MANAGER,
            BnbAddresses.QQQB, // router's "sDAI" quote token is QQQB on BNB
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
        // permissionless. Deploy-time AMM seed, not consensus.
        (bool success, bytes memory data) = pool.call(abi.encodeWithSignature("slot0()"));
        if (success && data.length >= 32) {
            uint160 sqrtPriceX96 = abi.decode(data, (uint160));
            if (sqrtPriceX96 == 0) {
                console.log("Initializing pool at initial price inputs...");
                bool qqqbIsToken0 = BnbAddresses.QQQB < address(wsxmr);
                uint160 targetSqrtPriceX96 = _priceToSqrtPriceX96(xmrPrice, qqqbPrice, qqqbIsToken0);
                (bool ok,) = pool.call(abi.encodeWithSignature("initialize(uint160)", targetSqrtPriceX96));
                require(ok, "Pool initialization failed");
                console.log("Pool initialized");
            } else {
                console.log("Pool already initialized");
            }
        }

        // Oracle-slot initialization is linear in the number of newly reserved
        // slots. Chunk the expansion because a direct 1 -> 1024 expansion can
        // exceed per-transaction gas caps on low-cost chains such as Base.
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(256);
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(512);
        IUniswapV3Pool(pool).increaseObservationCardinalityNext(1024);
        console.log("Observation cardinality bumped to 1024 in chunks");

        // Endogenous market-risk engine. The configured floor is immutable after
        // deployer lock. Zero permanently disables market-priced enforcement, so it
        // is accepted only when ALLOW_ENDOGENOUS_DISABLED=true is explicit.
        uint256 endogenousMinLiquidity = vm.envOr("ENDOGENOUS_MIN_LIQUIDITY", uint256(0));
        bool allowEndogenousDisabled = vm.envOr("ALLOW_ENDOGENOUS_DISABLED", false);
        require(endogenousMinLiquidity > 0 || allowEndogenousDisabled, "ENDOGENOUS_MIN_LIQUIDITY required");
        hub.setEndogenousRiskConfig(pool, endogenousMinLiquidity);
        uint256 endogenousMinDepthValue = vm.envOr("ENDOGENOUS_MIN_DEPTH_VALUE", uint256(0));
        bool allowEndogenousZeroDepth = vm.envOr("ALLOW_ENDOGENOUS_ZERO_DEPTH", false);
        require(
            endogenousMinLiquidity == 0 || endogenousMinDepthValue > 0 || allowEndogenousZeroDepth,
            "ENDOGENOUS_MIN_DEPTH_VALUE required"
        );
        if (endogenousMinDepthValue > 0) {
            hub.setEndogenousMinDepthValue(endogenousMinDepthValue);
            console.log("Endogenous minimum depth value:", endogenousMinDepthValue);
        }
        uint256 bootstrapGlobalDebtCap = vm.envOr("BOOTSTRAP_GLOBAL_DEBT_CAP", uint256(0));
        uint256 bootstrapVaultDebtCap = vm.envOr("BOOTSTRAP_VAULT_DEBT_CAP", uint256(0));
        bool allowBootstrapMintingDisabled = vm.envOr("ALLOW_BOOTSTRAP_MINTING_DISABLED", false);
        require(
            (bootstrapGlobalDebtCap > 0 && bootstrapVaultDebtCap > 0) || allowBootstrapMintingDisabled,
            "bootstrap debt caps required"
        );
        require(
            (bootstrapGlobalDebtCap == 0) == (bootstrapVaultDebtCap == 0),
            "bootstrap caps must both be zero or both nonzero"
        );
        hub.setBootstrapDebtCaps(bootstrapGlobalDebtCap, bootstrapVaultDebtCap);
        console.log("Bootstrap global debt cap:", bootstrapGlobalDebtCap);
        console.log("Bootstrap vault debt cap:", bootstrapVaultDebtCap);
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
        console.log("Network: BNB Smart Chain (ChainID: 56)");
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
        console.log("  OracleLPFacet:    ", address(oracleLPFacet));
        console.log("  VaultViewFacet:   ", address(vaultViewFacet));
        console.log("  MintViewFacet:    ", address(mintViewFacet));
        console.log("  CoLPPositionFacet:", address(coLPPositionFacet));
        console.log("  CoLPRequestFacet: ", address(coLPRequestFacet));
        console.log("  LiquidationBackstop:", address(liquidationBackstopFacet));
        console.log("  LiquidationKick:  ", address(liquidationKickFacet));
        console.log("");
        console.log("External Contracts:");
        console.log("  QQQB:             ", BnbAddresses.QQQB);
        console.log("  wsXMR/QQQB pool:  ", pool);
        console.log("============================================================");
        console.log("");
        console.log("Next steps:");
        console.log("1. Verify contracts on BscScan");
        console.log("2. Update frontend configuration with deployment.bnb.json");
        console.log("3. Configure LP server with deployed addresses");
        console.log("4. Seed external wsXMR/QQQB liquidity and monitor endogenous activation");
    }

    /// @dev sqrtPriceX96 for token1/token0 where the pair is QQQB/wsXMR.
    ///      QQQB is 18-decimal, wsXMR is 8-decimal — the raw-token price
    ///      ratio needs a 1e10 decimal correction.
    function _priceToSqrtPriceX96(uint256 xmrPrice, uint256 qqqbPrice, bool qqqbIsToken0)
        internal
        pure
        returns (uint160)
    {
        uint256 sqrtXmrPrice = _sqrt(xmrPrice);
        uint256 sqrtQqqbPrice = _sqrt(qqqbPrice);
        uint256 sqrt1e10 = 100000; // sqrt(1e10) = 1e5 — 18-dec vs 8-dec correction
        uint256 sqrtPriceX96;

        if (qqqbIsToken0) {
            // price = wsXMR/QQQB = qqqbPrice / (xmrPrice * 1e10)
            sqrtPriceX96 = (sqrtQqqbPrice * (1 << 96)) / (sqrtXmrPrice * sqrt1e10);
        } else {
            // price = QQQB/wsXMR = (xmrPrice * 1e10) / qqqbPrice
            sqrtPriceX96 = (sqrtXmrPrice * sqrt1e10 * (1 << 96)) / sqrtQqqbPrice;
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
