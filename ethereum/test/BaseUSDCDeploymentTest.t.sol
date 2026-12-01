// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {BaseTestBase} from "./BaseTestBase.sol";
import {BaseAddresses} from "../contracts/BaseAddresses.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {CoLPFacet} from "../contracts/facets/CoLPFacet.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniswapV3Pool} from "../contracts/interfaces/external/IUniswapV3Pool.sol";
import {Ed25519} from "../contracts/Ed25519.sol";

/**
 * @title Base USDC Deployment Tests
 * @notice Fork coverage for the actual Base beta collateral: native 6-decimal USDC.
 * @dev Unlike BaseMockTestBase this does not substitute an 18-decimal mock token.
 */
contract BaseUSDCDeploymentTest is BaseTestBase {
    function _resolveUnderlying() internal override returns (address) {
        return BaseAddresses.USDC;
    }

    function test_USDC_CollateralScaleIs1e12() public {
        assertEq(USDE, BaseAddresses.USDC, "test must use native Base USDC");
        assertEq(hub.collateralToken(), BaseAddresses.USDC, "hub collateral mismatch");
        assertEq(hub.collateralScale(), 1e12, "6-decimal USDC scale mismatch");
    }

    function test_USDC_RawNormalizedRoundTrip_OneMicroUSDC() public {
        uint256 oneRaw = 1;
        _lpVaultWithThreshold(lp, oneRaw, MIN_THRESHOLD);

        wsXmrStorage.Vault memory vault = VaultFacet(address(hub)).getVault(lp);
        assertEq(vault.collateralShares, 1e12, "1 raw USDC unit must normalize to 1e12 shares");

        vm.prank(lp);
        VaultFacet(address(hub)).withdrawCollateral(1e12);
        assertEq(IERC20(BaseAddresses.USDC).balanceOf(lp), oneRaw, "withdraw must return exactly 1 raw USDC unit");
    }

    function test_USDC_MintCapacityAndMintUseNormalizedCollateral() public {
        uint256 depositRaw = 10_000e6; // $10k USDC
        _lpVaultWithThreshold(lp, depositRaw, THRESHOLD_150);
        vm.startPrank(lp);
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        VaultFacet(address(hub)).setVaultMarketMetrics(100, 100);
        vm.stopPrank();

        wsXmrStorage.Vault memory vault = VaultFacet(address(hub)).getVault(lp);
        assertEq(vault.collateralShares, depositRaw * 1e12, "USDC deposit normalization mismatch");

        uint256 capacity = hub.getMintCapacity(lp);
        assertGt(capacity, 0, "USDC vault should have mint capacity");

        uint256 xmrAmount = 100_000_000_000; // 0.1 XMR atomic units -> 0.1 wsXMR
        bytes32 secret = bytes32(uint256(0x1111));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        vm.prank(user);
        bytes32 requestId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef))
        );
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(requestId, bytes32(uint256(0xABCD)), bytes32(uint256(0xABCD)), bytes32(uint256(0xdeadbeef)));
        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(requestId);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(requestId, secret);
        MintFacet(address(hub)).finalizeMint(requestId);

        vault = VaultFacet(address(hub)).getVault(lp);
        assertGt(vault.normalizedDebt, 0, "USDC-backed mint must create debt");
        assertGt(wsxmr.balanceOf(user), 0, "user must receive wsXMR");
    }

    function test_USDC_OnChainCoLPFulfillmentUsesRaw6DecimalCollateral() public {
        _initializePoolAt(420e18, 1e18);

        uint256 depositRaw = 10_000e6; // $10k USDC
        _lpVaultWithThreshold(lp, depositRaw, MIN_THRESHOLD);

        uint256 wsxmrAmount = 1e8; // 1 wsXMR
        deal(address(wsxmr), user, wsxmrAmount);
        vm.prank(user);
        wsxmr.approve(address(hub), wsxmrAmount);

        (, int24 referenceTick,,,,,) = IUniswapV3Pool(pool).slot0();
        uint256 collateralQuote = CoLPFacet(address(hub)).getCoLPQuoteCollateralAmount(wsxmrAmount, referenceTick);

        // At $420/XMR and $1/USDC, one wsXMR leg must be about 420 raw USDC
        // units (420e6 at 6 decimals), not 420e18 normalized units.
        assertGt(collateralQuote, 400e6, "USDC co-LP quote too low");
        assertLt(collateralQuote, 440e6, "USDC co-LP quote too high");

        vm.prank(user);
        bytes32 reqId = CoLPFacet(address(hub)).requestCoLP(lp, wsxmrAmount, block.timestamp + 1 hours);
        vm.prank(lp);
        uint256 tokenId = CoLPFacet(address(hub)).fulfillCoLP(reqId, collateralQuote, referenceTick);

        assertGt(tokenId, 0, "USDC co-LP fulfillment must mint a V3 position");
        assertGt(CoLPFacet(address(hub)).getPositionMetadata(tokenId).liquidity, 0, "position liquidity must be nonzero");
    }

    function test_USDC_PoolInitialization_Uses6To8DecimalScale() public {
        _initializePoolAt(420e18, 1e18);
        (uint160 sqrtPriceX96,,,,,,) = IUniswapV3Pool(pool).slot0();

        // Independently calculated expected sqrt prices for $420 XMR / $1 USDC.
        // token0=USDC: raw wsXMR/raw USDC = 100/420.
        // token0=wsXMR: raw USDC/raw wsXMR = 420/100.
        uint256 expected = router.collateralIsToken0()
            ? 38659384788624405450438213632
            : 162369416112222513447152123904;
        uint256 actual = uint256(sqrtPriceX96);
        uint256 diff = actual > expected ? actual - expected : expected - actual;
        assertLe(diff * 10000, expected * 5, "pool price must include the sqrt(100) 6-vs-8 decimal factor");
    }
}
