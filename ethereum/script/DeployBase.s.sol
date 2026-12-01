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
import "../contracts/BaseAddresses.sol";

/**
 * @title DeployBase
 * @notice Deploys the endogenous-CDP WrapSynth stack on Base with native USDC
 *         held raw as vault collateral.
 *
 * Security model:
 *   - No trusted third-party oracle is read by protocol execution.
 *   - Atomic mint/burn completion and refund paths are cryptographically enforced.
 *   - Collateral risk is gated by the deployment's own USDC/wsXMR Uniswap V3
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
contract DeployBase is VanityWsxmrDeployer {
    address constant VERIFIER = address(0);

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);

        // Deployment floors (normalized collateral units, 18-dec). A zero
        // MIN_THRESHOLD means derive an anti-dust floor at 150% of the deploy-time
        // XMR/USD ratio below. Set it explicitly for production parameter control.
        uint256 minThreshold = vm.envOr("MIN_THRESHOLD", uint256(0));
        uint256 kickBondMin = vm.envOr("KICK_BOND_MIN", uint256(0));

        console.log("============================================================");
        console.log("Starting Base Deployment (endogenous CDP, USDC collateral)");
        console.log("============================================================");
        console.log("Deployer:", deployer);
        console.log("Balance:", deployer.balance / 1e18, "ETH");
        console.log("");

        // Fixed XMR input for POOL INIT / static-floor derivation only — never consensus.
        // The pool must still acquire real trading history before endogenous activation.
        uint256 xmrPrice = vm.envOr("XMR_INITIAL_PRICE_USD", uint256(420)) * 1e18;
        console.log("XMR initial price input (pool init/static floor only):", xmrPrice / 1e18, "USD");

        // Native USDC is the deployment collateral and is treated as the USD
        // quote asset for deploy-time initialization. No external collateral
        // price fetch is needed; XMR_INITIAL_PRICE_USD remains a deploy-time input.
        uint256 collateralPrice = 1e18;
        console.log("USDC price input (pool init/static floor only):", collateralPrice / 1e18, "USD");

        if (minThreshold == 0) {
            uint256 spotCollateralPerWsxmr = (xmrPrice * 1e18) / collateralPrice;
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
            kickBondMin = (50e18 * 1e18) / collateralPrice;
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

        // Collateral is raw native USDC — no share adapter, no yield layer.
        // collateralScale is derived from the token's decimals (6 → 1e12).
        hub.setExternalAddresses(BaseAddresses.USDC);
        console.log("External addresses set (raw USDC)");
        console.log("");

        console.log("============================================================");
        console.log("STEP 6: Creating/Checking wsXMR/USDC Uniswap V3 Pool");
        console.log("============================================================");
        address token0 = BaseAddresses.USDC < address(wsxmr) ? BaseAddresses.USDC : address(wsxmr);
        address token1 = BaseAddresses.USDC < address(wsxmr) ? address(wsxmr) : BaseAddresses.USDC;
        address pool =
            IUniswapV3Factory(BaseAddresses.UNI_V3_FACTORY).getPool(token0, token1, BaseAddresses.WSXMR_POOL_FEE);

        if (pool == address(0)) {
            console.log("Creating Uniswap V3 pool (fee 3000)...");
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
            BaseAddresses.USDC, // router's quote token is native USDC on Base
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
                bool usdcIsToken0 = BaseAddresses.USDC < address(wsxmr);
                uint160 targetSqrtPriceX96 = _priceToSqrtPriceX96(xmrPrice, collateralPrice, usdcIsToken0);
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

        // Oracle-security weights are initialized to the beta defaults in the
        // constructor. They remain tunable only until deployer lock, so every
        // deployment writes the effective values explicitly from optional env
        // overrides before any lock decision.
        (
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
        ) = hub.getOracleSecurityModel();
        assumedHonestDirectBps = vm.envOr("ORACLE_ASSUMED_HONEST_DIRECT_BPS", assumedHonestDirectBps);
        dolWsxmrWeightBps = vm.envOr("ORACLE_DOL_WSXMR_WEIGHT_BPS", dolWsxmrWeightBps);
        coLPCollateralWeightBps = vm.envOr("ORACLE_COLP_COLLATERAL_WEIGHT_BPS", coLPCollateralWeightBps);
        coLPWsxmrWeightBps = vm.envOr("ORACLE_COLP_WSXMR_WEIGHT_BPS", coLPWsxmrWeightBps);
        oracleStressRatioBps = vm.envOr("ORACLE_STRESS_RATIO_BPS", oracleStressRatioBps);
        oracleStressSqrtMinusOneBps = vm.envOr("ORACLE_STRESS_SQRT_MINUS_ONE_BPS", oracleStressSqrtMinusOneBps);
        mintSecurityMultipleBps = vm.envOr("ORACLE_MINT_SECURITY_MULTIPLE_BPS", mintSecurityMultipleBps);
        fullSecurityMultipleBps = vm.envOr("ORACLE_FULL_SECURITY_MULTIPLE_BPS", fullSecurityMultipleBps);
        vaultSecurityMultipleBps = vm.envOr("ORACLE_VAULT_SECURITY_MULTIPLE_BPS", vaultSecurityMultipleBps);
        excessSecurityMultipleBps = vm.envOr("ORACLE_EXCESS_SECURITY_MULTIPLE_BPS", excessSecurityMultipleBps);
        hub.setOracleSecurityModel(
            assumedHonestDirectBps,
            dolWsxmrWeightBps,
            coLPCollateralWeightBps,
            coLPWsxmrWeightBps,
            oracleStressRatioBps,
            oracleStressSqrtMinusOneBps,
            mintSecurityMultipleBps,
            fullSecurityMultipleBps,
            vaultSecurityMultipleBps,
            excessSecurityMultipleBps
        );
        console.log("Oracle assumed honest direct bps:", assumedHonestDirectBps);
        console.log("Oracle DOL wsXMR weight bps:", dolWsxmrWeightBps);
        console.log("Oracle co-LP collateral weight bps:", coLPCollateralWeightBps);
        console.log("Oracle co-LP wsXMR weight bps:", coLPWsxmrWeightBps);
        console.log("Oracle stress ratio bps:", oracleStressRatioBps);
        console.log("Oracle stress sqrt minus one bps:", oracleStressSqrtMinusOneBps);
        console.log("Oracle mint security multiple bps:", mintSecurityMultipleBps);
        console.log("Oracle full security multiple bps:", fullSecurityMultipleBps);
        console.log("Oracle vault security multiple bps:", vaultSecurityMultipleBps);
        console.log("Oracle excess security multiple bps:", excessSecurityMultipleBps);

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
        console.log("STEP 9: Locking Deployer Powers (IRREVERSIBLE unless skipped)");
        console.log("============================================================");
        // Mainnet production deployments should leave this unset/false. For an
        // iterative beta, SKIP_FINAL_LOCK=true deliberately preserves deployer
        // patching/tuning powers; that trust tradeoff must be disclosed to users.
        bool skipFinalLock = vm.envOr("SKIP_FINAL_LOCK", false);
        if (skipFinalLock) {
            console.log("SKIP_FINAL_LOCK=true - deployer powers intentionally left unlocked for beta");
        } else {
            wsxmr.lockHub();
            hub.lockDeployer();
            console.log("Deployer powers permanently locked.");
        }
        console.log("wsXMR.hubLocked():", wsxmr.hubLocked());
        console.log("wsXmrHub.deployerOperationsLocked():", hub.deployerOperationsLocked());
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
        console.log("  OracleLPFacet:    ", address(oracleLPFacet));
        console.log("  VaultViewFacet:   ", address(vaultViewFacet));
        console.log("  MintViewFacet:    ", address(mintViewFacet));
        console.log("  CoLPPositionFacet:", address(coLPPositionFacet));
        console.log("  CoLPRequestFacet: ", address(coLPRequestFacet));
        console.log("  LiquidationBackstop:", address(liquidationBackstopFacet));
        console.log("  LiquidationKick:  ", address(liquidationKickFacet));
        console.log("");
        console.log("External Contracts:");
        console.log("  USDC:             ", BaseAddresses.USDC);
        console.log("  wsXMR/USDC pool:  ", pool);
        console.log("============================================================");
        console.log("");
        console.log("Next steps:");
        console.log("1. Verify contracts on BaseScan");
        console.log("2. Update frontend configuration with deployment.base.json");
        console.log("3. Configure LP server with deployed addresses");
        console.log("4. Seed external wsXMR/USDC liquidity and monitor endogenous activation");
    }

    /// @dev sqrtPriceX96 for token1/token0 where the pair is USDC/wsXMR.
    ///      USDC has 6 decimals and wsXMR has 8, so raw-unit prices differ from
    ///      whole-token prices by sqrt(10^(8-6)) = 10.
    function _priceToSqrtPriceX96(uint256 xmrPrice, uint256 collateralPrice, bool usdcIsToken0)
        internal
        pure
        returns (uint160)
    {
        uint256 sqrtXmrPrice = _sqrt(xmrPrice);
        uint256 sqrtCollateralPrice = _sqrt(collateralPrice);
        uint256 sqrtPriceX96;

        if (usdcIsToken0) {
            // token1/token0 = raw wsXMR per raw USDC = 100 × collateralPrice/xmrPrice.
            sqrtPriceX96 = (sqrtCollateralPrice * 10 * (1 << 96)) / sqrtXmrPrice;
        } else {
            // token1/token0 = raw USDC per raw wsXMR = xmrPrice/(100 × collateralPrice).
            sqrtPriceX96 = (sqrtXmrPrice * (1 << 96)) / (sqrtCollateralPrice * 10);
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
}
