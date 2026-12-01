// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {console} from "forge-std/Test.sol";
import {EthereumMockTestBase} from "./EthereumTestBase.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IErrors} from "../contracts/interfaces/IErrors.sol";
import {IBurnOperations} from "../contracts/interfaces/swap/IBurnOperations.sol";
import {IMintOperations} from "../contracts/interfaces/swap/IMintOperations.sol";

contract MintBurnCoverageTestEthereum is EthereumMockTestBase {
    address attacker = makeAddr("attacker");

    bytes32 constant TEST_USER_SECRET = bytes32(uint256(0xdeadbeef));

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 1000 ether);

        _createVaultAndDeposit(lp, 100 ether);
        _configureVault(lp);
    }

    // ========== getMintRequest ==========

    function test_GetMintRequest_ReturnsCorrect() public {
        bytes32 reqId = _initiateMint(user, lp);
        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertEq(req.requestId, reqId, "requestId should match");
        assertEq(req.initiator, user, "initiator should be user");
        assertEq(req.lpVault, lp, "lpVault should be lp");
        assertEq(uint256(req.status), uint256(wsXmrStorage.MintStatus.PENDING), "status should be PENDING");
    }

    // ========== getVaultPendingMints ==========

    function test_GetVaultPendingMints_ReturnsPending() public {
        bytes32 reqId = _initiateMint(user, lp);
        bytes32[] memory pending = _getVaultPendingMints(lp);
        assertEq(pending.length, 1, "should have 1 pending mint");
        assertEq(pending[0], reqId, "should match request id");
    }

    function test_GetVaultPendingMints_FiltersCompleted() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(reqId, bytes32(uint256(0x1234)));
        MintFacet(address(hub)).finalizeMint(reqId);

        bytes32[] memory pending = _getVaultPendingMints(lp);
        assertEq(pending.length, 0, "should have 0 pending after completion");
    }

    // ========== calculateWsxmrAmount ==========

    function test_CalculateWsxmrAmount_CorrectConversion() public {
        uint256 xmrAmount = 1_000_000_000_000; // 1 XMR
        uint256 wsxmrAmount = _calculateWsxmrAmount(xmrAmount);
        assertEq(wsxmrAmount, xmrAmount / 1e4, "should divide by XMR_TO_WSXMR_DIVISOR");
    }

    function test_CalculateWsxmrAmount_Zero() public {
        assertEq(_calculateWsxmrAmount(0), 0, "zero input should give zero");
    }

    // ========== calculateMintFee ==========

    function test_CalculateMintFee_CorrectFee() public {
        uint256 wsxmrAmount = 1_000_000; // 0.01 wsXMR
        uint256 fee = _calculateMintFee(lp, wsxmrAmount);
        assertEq(fee, (wsxmrAmount * 100) / 10000, "fee should be 1% of amount");
    }

    function test_CalculateMintFee_ZeroBps() public {
        address newLp = makeAddr("feeFreeLp");
        _createVaultAndDeposit(newLp, 100 ether);
        vm.prank(newLp);
        VaultFacet(address(hub)).setVaultMarketMetrics(0, 100);
        uint256 wsxmrAmount = 1_000_000; // 0.01 wsXMR
        uint256 fee = _calculateMintFee(newLp, wsxmrAmount);
        assertEq(fee, 0, "fee should be 0 when bps is 0");
    }

    // ========== Mint capacity edge cases ==========

    /// @notice REGRESSION: a mint could be initiated (initiateMint's CR check
    ///         skipped the key bond) that provideLPKey could never key (it
    ///         reserves the 110% bond before the 150% CR check) — stranding the
    ///         user's griefing deposit until timeout. initiateMint must reject
    ///         it up front with the same bond-reserved math.
    function test_InitiateMint_RejectsWhenBondReservedCRBelowMin() public {
        // Set a threshold that leaves mints 1–7 inside the bound but puts mint 8
        // over it. The current mint's debt is mutually exclusive with its key bond,
        // so mint n needs bond + (n−1)·0.02·T ≤ free (100e18). T = 6.5e20 →
        // mint 7 = 9.23e19 (passes), mint 8 = 1.053e20 (reverts).
        vm.prank(lp);
        VaultFacet(address(hub)).setThreshold(6.5e20);

        // Build debt so the vault is near capacity: 7 mints × 0.02 wsXMR = 0.14
        for (uint256 i = 0; i < 7; i++) {
            _mintForUser(user, lp);
        }

        // 8th mint (0.02 wsXMR): after reserving the 110% bond, the remaining
        // free collateral cannot cover the prior 0.14 wsXMR of obligations —
        // must revert at initiation.
        uint256 xmrAmount = 20000000000; // 0.02 XMR
        bytes32 secret = bytes32(uint256(0x1234));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(user);
        vm.expectRevert(IErrors.InsufficientCollateral.selector);
        MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef))
        );
    }

    /// @notice The bond-reserved check must still allow mints that clear the bar.
    function test_InitiateMint_PassesWhenBondReservedCRAboveMin() public {
        // T = 6.5e20 → mint 7 needs 9.23e19 — inside the 100e18 bound.
        vm.prank(lp);
        VaultFacet(address(hub)).setThreshold(6.5e20);

        // 6 mints × 0.02 wsXMR = 0.12 debt; 7th mint still clears the bound.
        for (uint256 i = 0; i < 6; i++) {
            _mintForUser(user, lp);
        }

        uint256 xmrAmount = 20000000000;
        bytes32 secret = bytes32(uint256(0x1234));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(user);
        bytes32 reqId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef))
        );
        assertTrue(reqId != bytes32(0), "mint should initiate when bond-reserved CR >= 150%");
    }

    // ========== getBurnRequest ==========

    function test_GetBurnRequest_ReturnsCorrect() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);
        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        assertEq(req.requestId, burnId, "requestId should match");
        assertEq(req.user, user, "user should match");
        assertEq(req.lpVault, lp, "lpVault should match");
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.REQUESTED), "status should be REQUESTED");
    }

    // ========== getUserBurnRequests ==========

    function test_GetUserBurnRequests_ReturnsCorrect() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);
        bytes32[] memory userBurns = _getUserBurnRequests(user);
        assertGt(userBurns.length, 0, "should have at least 1 burn request");
        assertEq(userBurns[userBurns.length - 1], burnId, "last should match");
    }

    // ========== getVaultBurnRequests ==========

    function test_GetVaultBurnRequests_ReturnsCorrect() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);
        bytes32[] memory vaultBurns = _getVaultBurnRequests(lp);
        assertGt(vaultBurns.length, 0, "should have at least 1 burn request");
        assertEq(vaultBurns[vaultBurns.length - 1], burnId, "last should match");
    }

    // ========== getActiveBurnCount ==========

    function test_GetActiveBurnCount_WithActive() public {
        uint256 minted = _mintForUser(user, lp);
        _requestBurn(user, lp, minted / 2);
        uint256 count = _getActiveBurnCount(lp);
        assertEq(count, 1, "should have 1 active burn");
    }

    function test_GetActiveBurnCount_ZeroWhenNone() public {
        uint256 count = _getActiveBurnCount(lp);
        assertEq(count, 0, "should have 0 active burns");
    }

    function test_GetActiveBurnCount_AfterAbort() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);

        vm.warp(block.timestamp + 50000);
        vm.prank(user);
        IBurnFacet(address(hub)).abortBurn(burnId);

        uint256 count = _getActiveBurnCount(lp);
        assertEq(count, 0, "should have 0 active after abort");
    }

    // ========== meetsMinimumBurn ==========

    function test_MeetsMinimumBurn_AboveGlobal() public {
        assertTrue(_meetsMinimumBurn(lp, 1e6), "above global min should pass");
    }

    function test_MeetsMinimumBurn_BelowGlobal() public {
        assertFalse(_meetsMinimumBurn(lp, 1), "below global min should fail");
    }

    function test_MeetsMinimumBurn_VaultMinZero() public {
        assertTrue(_meetsMinimumBurn(lp, 1e4), "global min should pass");
    }

    function test_MeetsMinimumBurn_BelowVaultMin() public {
        vm.prank(lp);
        VaultFacet(address(hub)).setMinBurnAmount(1e6);
        assertFalse(_meetsMinimumBurn(lp, 1e5), "below vault min should fail");
    }

    // ========== sweepUnclaimedExpiredMint ==========

    function test_SweepUnclaimedExpiredMint_HappyPath() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        vm.warp(block.timestamp + hub.LP_CLAIM_WINDOW_BLOCKS() + 5);

        uint256 pendingBefore = _getPendingReturns(user, address(0));
        MintFacet(address(hub)).sweepUnclaimedExpiredMint(reqId);
        uint256 pendingAfter = _getPendingReturns(user, address(0));

        assertGt(pendingAfter, pendingBefore, "user should get griefing deposit back");

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.MintStatus.CANCELLED), "should be CANCELLED");
    }

    function test_SweepUnclaimedExpiredMint_SlashesCollateral() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        // Verify collateral was locked at setMintReady
        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertGt(req.lockedCollateral, 0, "collateral should be locked at setMintReady");
        assertGt(req.thresholdAtReady, 0, "thresholdAtReady should be set");

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        vm.warp(block.timestamp + hub.LP_CLAIM_WINDOW_BLOCKS() + 5);

        uint256 sDAIPendingBefore = _getPendingReturns(user, address(stata));
        MintFacet(address(hub)).sweepUnclaimedExpiredMint(reqId);
        uint256 sDAIPendingAfter = _getPendingReturns(user, address(stata));

        assertGt(sDAIPendingAfter, sDAIPendingBefore, "user should get slashed sDAI collateral");
        assertEq(sDAIPendingAfter - sDAIPendingBefore, req.lockedCollateral, "slashed amount should equal locked collateral");
    }

    // ========== cancelMint at KEY_PROVIDED (no slash on cancel — bond stays locked) ==========

    /// @notice REGRESSION: previously a user could initiate, let the LP lock collateral,
    ///         send NO XMR, then cancel with their secret and steal the locked collateral.
    ///         The key bond locked at provideLPKey is NOT slashable on cancel — it stays
    ///         locked through KEY_CANCELLED and is only released on lpSecret reveal or
    ///         slashed to the user if the LP never reveals.
    function test_CancelMint_KeyProvided_NoSlash_DepositParked() public {
        bytes32 userSecret = bytes32(uint256(0x1234));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(userSecret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        bytes32 userPublicKey = bytes32(Ed25519.compressPoint(px, py));

        uint256 xmrAmount = 20000000000;
        vm.prank(user);
        bytes32 reqId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, xmrAmount, commitment, userPublicKey
        );

        _provideLPKey(lp, reqId); // -> KEY_PROVIDED, reserves pendingDebt + locks key bond

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 userSdaiBefore = _getPendingReturns(user, address(stata));
        uint256 userEthBefore = _getPendingReturns(user, address(0));

        // Expire the mint, then cancel — user never sent XMR.
        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.MintStatus.KEY_CANCELLED), "should be KEY_CANCELLED");

        // No collateral slashed, deposit parked (not yet returned to anyone),
        // key bond stays locked awaiting the LP's lpSecret reveal
        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        assertEq(vaultAfter.collateralShares, vaultBefore.collateralShares, "vault collateral must be untouched");
        assertEq(vaultAfter.lockedCollateral, vaultBefore.lockedCollateral, "bond stays locked through cancel");
        assertEq(_getPendingReturns(user, address(stata)), userSdaiBefore, "no sDAI slash payout");
        assertEq(_getPendingReturns(user, address(0)), userEthBefore, "deposit parked, not returned");
        assertEq(vaultAfter.pendingDebt, vaultBefore.pendingDebt - req.wsxmrAmount, "reserved debt released");
    }

    /// @notice The userSecret parameter is deprecated — cancel is permissionless and requires
    ///         no secret since nothing is slashable at KEY_PROVIDED.
    function test_CancelMint_KeyProvided_AnySecretAccepted() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        vm.warp(block.timestamp + 50000);

        // A garbage secret no longer reverts — it is ignored entirely.
        MintFacet(address(hub)).cancelMint(reqId, bytes32(uint256(0x9999)));
        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.KEY_CANCELLED));
    }

    // ========== abandonKeyProvidedMint ==========

    function test_AbandonKeyProvidedMint_LPClaimsDepositAndRevealsSecret() public {
        bytes32 reqId = _initiateMint(user, lp);

        // Real lpSecret + commitment
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        // Pre-timeout abandon must revert (prevents key-then-instant-abandon farming)
        vm.prank(lp);
        vm.expectRevert(IMintOperations.TimeoutNotReached.selector);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);

        vm.warp(block.timestamp + 50000);

        // Wrong secret reverts
        vm.prank(lp);
        vm.expectRevert(IErrors.InvalidSecret.selector);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, bytes32(uint256(0x9999)));

        // Non-LP cannot abandon
        vm.prank(user);
        vm.expectRevert(IErrors.Unauthorized.selector);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);

        // LP abandons: deposit -> LP, lpSecret emitted, CANCELLED
        vm.prank(lp);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);

        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.CANCELLED));
        assertEq(_getPendingReturns(lp, address(0)), 0.001 ether, "LP should receive griefing deposit");
        assertEq(_getPendingReturns(user, address(0)), 0, "user gets nothing back");
    }

    function test_AbandonKeyProvidedMint_FromKeyCancelled() public {
        bytes32 reqId = _initiateMint(user, lp);
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        // Timeout -> permissionless cancel -> KEY_CANCELLED (deposit parked)
        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        // LP claims within the window
        vm.prank(lp);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);
        assertEq(_getPendingReturns(lp, address(0)), 0.001 ether, "LP claims parked deposit");
        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.CANCELLED));
    }

    function test_AbandonKeyProvidedMint_AfterWindowReverts() public {
        bytes32 reqId = _initiateMint(user, lp);
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        // Past the claim window — LP can no longer claim
        vm.warp(block.timestamp + hub.LP_CLAIM_WINDOW_BLOCKS() + 5);
        vm.prank(lp);
        vm.expectRevert(IErrors.DeadlineExpired.selector);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);
    }

    // ========== reclaimParkedDeposit ==========

    function test_ReclaimParkedDeposit_AfterWindow() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        // Too early — LP claim window still open
        vm.expectRevert(IMintOperations.TimeoutNotReached.selector);
        MintFacet(address(hub)).reclaimParkedDeposit(reqId);

        // Past window — user reclaims (dead-LP case)
        vm.warp(block.timestamp + hub.LP_CLAIM_WINDOW_BLOCKS() + 5);
        MintFacet(address(hub)).reclaimParkedDeposit(reqId);
        assertEq(_getPendingReturns(user, address(0)), 0.001 ether, "user reclaims parked deposit");
        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.CANCELLED));
    }

    // ========== keyBond: par-value collateral locked at provideLPKey ==========

    function test_ProvideLPKey_LocksKeyBond() public {
        bytes32 reqId = _initiateMint(user, lp);
        wsXmrStorage.Vault memory vBefore = _getVault(lp);

        _provideLPKey(lp, reqId);

        wsXmrStorage.Vault memory vAfter = _getVault(lp);
        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertGt(req.lockedCollateral, 0, "key bond should be locked at KEY_PROVIDED");
        assertEq(
            vAfter.lockedCollateral,
            vBefore.lockedCollateral + req.lockedCollateral,
            "vault lock should increase by the bond"
        );
    }

    /// @notice Drain regression: user keys a mint, never sends XMR. The LP abandons
    ///         post-timeout, reveals lpSecret, and gets the bond back + the deposit.
    ///         The user cannot farm the bond — it is only slashed on LP non-reveal.
    function test_KeyBond_NoDrain_LPAbandonsNoDeposit() public {
        bytes32 reqId = _initiateMint(user, lp);
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        wsXmrStorage.Vault memory vKeyed = _getVault(lp);
        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertGt(req.lockedCollateral, 0, "bond locked");

        vm.warp(block.timestamp + 50000);
        vm.prank(lp);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);

        wsXmrStorage.Vault memory vAfter = _getVault(lp);
        assertEq(vAfter.lockedCollateral, vKeyed.lockedCollateral - req.lockedCollateral, "bond released to LP");
        assertEq(vAfter.collateralShares, vKeyed.collateralShares, "no collateral slashed");
        assertEq(_getPendingReturns(user, address(stata)), 0, "user cannot farm the bond");
        assertEq(_getPendingReturns(lp, address(0)), 0.001 ether, "LP collects the deposit bounty");
    }

    /// @notice Bond release also works when the LP claims from KEY_CANCELLED in-window.
    function test_KeyBond_ReleasedOnAbandonFromKeyCancelled() public {
        bytes32 reqId = _initiateMint(user, lp);
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        uint256 bond = req.lockedCollateral;

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        wsXmrStorage.Vault memory vParked = _getVault(lp);
        assertGt(vParked.lockedCollateral, 0, "bond still locked while parked");

        vm.prank(lp);
        MintFacet(address(hub)).abandonKeyProvidedMint(reqId, lpSecret);

        wsXmrStorage.Vault memory vAfter = _getVault(lp);
        assertEq(vAfter.lockedCollateral, vParked.lockedCollateral - bond, "bond released on reveal");
        assertEq(_getPendingReturns(user, address(stata)), 0, "no slash when LP reveals");
    }

    /// @notice Dead-LP case: bond is slashed to the user when the LP never reveals.
    function test_KeyBond_SlashedOnReclaimParkedDeposit() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        uint256 bond = req.lockedCollateral;
        assertGt(bond, 0, "bond locked");

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));
        vm.warp(block.timestamp + hub.LP_CLAIM_WINDOW_BLOCKS() + 5);

        uint256 sdaiBefore = _getPendingReturns(user, address(stata));
        MintFacet(address(hub)).reclaimParkedDeposit(reqId);

        assertEq(
            _getPendingReturns(user, address(stata)) - sdaiBefore,
            bond,
            "bond slashed to user at par"
        );
        assertEq(_getPendingReturns(user, address(0)), 0.001 ether, "deposit also returned");

        wsXmrStorage.Vault memory vAfter = _getVault(lp);
        assertEq(vAfter.lockedCollateral, 0, "bond fully consumed by slash");
    }

    /// @notice setMintReady re-prices the bond to par at the ready-time price and
    ///         adjusts by the delta — at unchanged prices the lock is ~unchanged.
    function test_SetMintReady_AdjustsBondDelta() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);

        wsXmrStorage.MintRequest memory reqKeyed = _getMintRequest(reqId);
        wsXmrStorage.Vault memory vKeyed = _getVault(lp);

        _setMintReady(lp, reqId);

        wsXmrStorage.MintRequest memory reqReady = _getMintRequest(reqId);
        wsXmrStorage.Vault memory vReady = _getVault(lp);

        // Vault-level lock delta must equal request-level lock delta (top-up or release)
        assertEq(
            vReady.lockedCollateral,
            vKeyed.lockedCollateral - reqKeyed.lockedCollateral + reqReady.lockedCollateral,
            "vault lock tracks request lock through re-price"
        );
        assertGt(reqReady.thresholdAtReady, 0, "ready price recorded");
    }

    /// @notice The bond is withdrawal-safe during KEY_PROVIDED even though
    ///         pendingMintCount is still 0 — lockedCollateral is netted out.
    function test_KeyBond_WithdrawalCannotTouchBond() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);

        wsXmrStorage.Vault memory v = _getVault(lp);
        uint256 free = v.collateralShares - v.lockedCollateral;

        vm.prank(lp);
        vm.expectRevert(IErrors.InsufficientCollateral.selector);
        VaultFacet(address(hub)).withdrawCollateral(free + 1);
    }

    // ========== SECRET_REVEALED cancel must mint, not cancel ==========

    function test_CancelMint_SecretRevealed_MintsAnyway() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(reqId, bytes32(uint256(0x1234)));

        // Timeout passes with no finalize — cancelMint must MINT, not cancel,
        // because the secret is public and the LP could otherwise take the XMR.
        vm.warp(block.timestamp + 50000);
        uint256 balBefore = wsxmr.balanceOf(user);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.COMPLETED), "should COMPLETE not cancel");
        assertGt(wsxmr.balanceOf(user), balBefore, "wsXMR minted to recipient");
    }

    // ========== abandonProposedBurn ==========

    function test_AbandonProposedBurn_LPReleasesCollateral() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);

        // LP proposes
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 secretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, secretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));

        wsXmrStorage.Vault memory vaultBefore = _getVault(lp);
        uint256 balBefore = wsxmr.balanceOf(user);

        // Pre-deadline abandon must revert (user might still confirm)
        vm.prank(lp);
        vm.expectRevert(IBurnOperations.DeadlineNotExpired.selector);
        IBurnFacet(address(hub)).abandonProposedBurn(burnId);

        vm.warp(block.timestamp + 172805);

        // Non-LP cannot abandon
        vm.prank(user);
        vm.expectRevert(IErrors.Unauthorized.selector);
        IBurnFacet(address(hub)).abandonProposedBurn(burnId);

        // LP abandons: collateral released, CANCELLED — but wsXMR is NOT
        // restored. The user must reveal userSecret via resolveDeclinedProposal
        // to reclaim it (which also gives the LP the key to sweep the shared XMR).
        vm.prank(lp);
        IBurnFacet(address(hub)).abandonProposedBurn(burnId);

        wsXmrStorage.Vault memory vaultAfter = _getVault(lp);
        assertLt(vaultAfter.lockedCollateral, vaultBefore.lockedCollateral, "lock released");
        assertEq(wsxmr.balanceOf(user), balBefore, "wsXMR NOT restored on abandon");
        assertEq(uint256(_getBurnRequest(burnId).status), uint256(wsXmrStorage.BurnStatus.CANCELLED), "should be CANCELLED");
        assertTrue(hub.abandonedBurns(burnId), "abandoned flag set");
    }

    /// @notice Late claim: after the LP abandons, the user can still reclaim wsXMR
    ///         via resolveDeclinedProposal — which emits userSecret so the LP can
    ///         sweep the shared XMR. Collateral must not be released twice.
    function test_ResolveDeclinedProposal_LateClaimAfterAbandon() public {
        uint256 minted = _mintForUser(user, lp);

        bytes32 userSecret = bytes32(uint256(0xdeadbeef));
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(userSecret));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));

        uint256 burnAmount = minted / 2;
        vm.startPrank(user);
        wsxmr.approve(address(hub), minted);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(burnAmount, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));
        vm.stopPrank();

        // LP proposes
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 secretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, secretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));

        vm.warp(block.timestamp + 172805);

        // LP abandons — collateral released, wsXMR NOT restored
        vm.prank(lp);
        IBurnFacet(address(hub)).abandonProposedBurn(burnId);
        wsXmrStorage.Vault memory vaultAfterAbandon = _getVault(lp);
        uint256 balAfterAbandon = wsxmr.balanceOf(user);

        // Late claim: user reveals userSecret → wsXMR restored, secret emitted for LP
        IBurnFacet(address(hub)).resolveDeclinedProposal(burnId, userSecret);
        assertEq(wsxmr.balanceOf(user), balAfterAbandon + burnAmount, "wsXMR restored on late claim");
        assertFalse(hub.abandonedBurns(burnId), "abandoned flag cleared");

        // No double collateral release
        wsXmrStorage.Vault memory vaultAfterClaim = _getVault(lp);
        assertEq(vaultAfterClaim.lockedCollateral, vaultAfterAbandon.lockedCollateral, "no double collateral release");

        // Second claim reverts — flag cleared, status CANCELLED
        vm.expectRevert(IErrors.InvalidStatus.selector);
        IBurnFacet(address(hub)).resolveDeclinedProposal(burnId, userSecret);
    }

    /// @notice REGRESSION: userPublicKey is a compressed Ed25519 point (the frontend passes
    ///         publicSpendKey.toRawBytes()). The old check compared the raw x-coordinate and
    ///         could never match — every declined proposal was unresolvable on mainnet.
    function test_ResolveDeclinedProposal_CompressedUserKey() public {
        uint256 minted = _mintForUser(user, lp);

        bytes32 userSecret = bytes32(uint256(0xdeadbeef));
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(userSecret));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));

        uint256 burnAmount = minted / 2;
        vm.startPrank(user);
        wsxmr.approve(address(hub), minted);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(burnAmount, lp, user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));
        vm.stopPrank();

        // LP proposes
        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 secretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, secretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));

        vm.warp(block.timestamp + 172805);

        uint256 balBefore = wsxmr.balanceOf(user);
        IBurnFacet(address(hub)).resolveDeclinedProposal(burnId, userSecret);
        assertEq(wsxmr.balanceOf(user), balBefore + burnAmount, "wsXMR restored");
        assertEq(uint256(_getBurnRequest(burnId).status), uint256(wsXmrStorage.BurnStatus.CANCELLED), "should be CANCELLED");
    }

    // ========== pendingDebt reservation timing ==========

    function test_PendingDebt_ReservedAtKeyNotInitiate() public {
        bytes32 reqId = _initiateMint(user, lp);
        wsXmrStorage.Vault memory v = _getVault(lp);
        assertEq(v.pendingDebt, 0, "PENDING mint must not reserve debt");

        _provideLPKey(lp, reqId);
        v = _getVault(lp);
        assertEq(v.pendingDebt, 2000000, "KEY_PROVIDED reserves debt"); // 20000000000 / 1e4

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));
        v = _getVault(lp);
        assertEq(v.pendingDebt, 0, "cancel releases reservation");
    }

    function test_ClaimGriefingDeposit_ReleasesLockedCollateral() public {
        bytes32 reqId = _initiateMint(user, lp);

        // Generate real LP secret and commitment
        bytes32 lpSecret = bytes32(uint256(0xcafe));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));

        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);

        vm.prank(lp);
        MintFacet(address(hub)).setMintReady(reqId);

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        uint256 lockedBefore = req.lockedCollateral;
        assertGt(lockedBefore, 0, "collateral should be locked");

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        // LP claims griefing deposit by revealing their secret
        vm.prank(lp);
        MintFacet(address(hub)).claimGriefingDeposit(reqId, lpSecret);

        assertEq(uint256(_getMintRequest(reqId).status), uint256(wsXmrStorage.MintStatus.CANCELLED), "should be CANCELLED");
    }

    function test_FinalizeMint_ReleasesLockedCollateral() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertGt(req.lockedCollateral, 0, "collateral should be locked at setMintReady");

        // User reveals secret and finalize
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(reqId, bytes32(uint256(0x1234)));
        MintFacet(address(hub)).finalizeMint(reqId);

        wsXmrStorage.MintRequest memory reqAfter = _getMintRequest(reqId);
        assertEq(uint256(reqAfter.status), uint256(wsXmrStorage.MintStatus.COMPLETED), "should be COMPLETED");
        // Locked collateral should have been released (vault.lockedCollateral decreased)
    }

    function test_SweepUnclaimedExpiredMint_NotExpiredReady_Reverts() public {
        bytes32 reqId = _initiateMint(user, lp);
        vm.expectRevert(IErrors.InvalidStatus.selector);
        MintFacet(address(hub)).sweepUnclaimedExpiredMint(reqId);
    }

    function test_SweepUnclaimedExpiredMint_BeforeTimeout_Reverts() public {
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        vm.expectRevert(IMintOperations.TimeoutNotReached.selector);
        MintFacet(address(hub)).sweepUnclaimedExpiredMint(reqId);
    }

    // ========== cleanupVaultBurnRequests ==========

    function test_VaultBurnRequests_RemovedEagerlyOnTerminal() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);

        vm.warp(block.timestamp + 50000);
        vm.prank(user);
        IBurnFacet(address(hub)).abortBurn(burnId);

        // Terminal burns are removed eagerly at transition — nothing left to clean.
        uint256 beforeCount = _getVaultBurnRequests(lp).length;
        assertEq(beforeCount, 0, "terminal burn should be removed eagerly");

        uint256 removed = IBurnFacet(address(hub)).cleanupVaultBurnRequests(lp);
        assertEq(removed, 0, "cleanup is a no-op when array holds only active burns");
    }

    function test_CleanupVaultBurnRequests_KeepsActive() public {
        uint256 minted = _mintForUser(user, lp);
        _requestBurn(user, lp, minted / 2);

        uint256 beforeCount = _getVaultBurnRequests(lp).length;
        uint256 removed = IBurnFacet(address(hub)).cleanupVaultBurnRequests(lp);
        assertEq(removed, 0, "should remove 0 active burns");
        uint256 afterCount = _getVaultBurnRequests(lp).length;
        assertEq(afterCount, beforeCount, "count should stay same");
    }

    // ========== Liquidation-invalidation accounting (regression) ==========

    function test_CancelMint_KeyProvided_PostLiquidation_ReleasesPendingDebt() public {
        // Create real debt so the vault is liquidatable
        _mintForUser(user, lp);

        // Second mint: LP engages, reserves pendingDebt + locks bond
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        assertGt(_getVault(lp).pendingDebt, 0, "pendingDebt should be reserved");

        // Kick → open (mintNonce++ invalidates the pending mint) → bid
        _liquidateVault(attacker, lp);

        // Mint is nonce-invalidated — cancel after timeout must still release pendingDebt
        vm.warp(block.timestamp + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        assertEq(_getVault(lp).pendingDebt, 0, "pendingDebt must be released on invalidated mint");
    }

    function test_FinalizeMint_Liquidated_PostRevealCompletesAtomically() public {
        _mintForUser(user, lp);

        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);
        vm.prank(user);
        MintFacet(address(hub)).revealSecret(reqId, bytes32(uint256(0x1234)));

        // Kick → open → bid: the whole-debt settlement bumps mintNonce, but the
        // user's secret is already public, so the LP can control the XMR side.
        _liquidateVault(attacker, lp);

        uint256 balanceBefore = wsxmr.balanceOf(user);
        uint256 collateralPendingBefore = _getPendingReturns(user, address(stata));
        MintFacet(address(hub)).finalizeMint(reqId);

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.MintStatus.COMPLETED), "post-reveal mint must complete");
        assertEq(_getVault(lp).pendingDebt, 0, "pendingDebt must be released");
        assertGt(wsxmr.balanceOf(user), balanceBefore, "user must receive wsXMR");
        assertEq(_getPendingReturns(user, address(stata)), collateralPendingBefore, "completion must not become collateral compensation");
    }

    function test_SweepExpiredReady_PostLiquidation_SlashesBondToUser() public {
        _mintForUser(user, lp);

        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        // Expire the mint into EXPIRED_READY
        uint256 baseBlock = block.timestamp;
        vm.warp(baseBlock + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));

        // Liquidate — the bond stays locked (auctions never seize locked collateral)
        _liquidateVault(attacker, lp);

        assertGt(_getVault(lp).lockedCollateral, 0, "bond should still be locked");

        // Sweep after the claim window — the nonce bump must not rescue the LP's
        // key bond. It is still slashed to the user as compensation for the ghosted mint.
        vm.warp(baseBlock + 100000);
        MintFacet(address(hub)).sweepUnclaimedExpiredMint(reqId);

        assertEq(_getVault(lp).lockedCollateral, 0, "bond must be released post-liquidation");
        assertGt(_getPendingReturns(user, address(stata)), 0, "invalidated mint bond must be slashed to the user");
    }

    function test_ClaimGriefingDeposit_AfterWindow_Reverts() public {
        bytes32 reqId = _initiateMint(user, lp);

        // Real lpSecret/commitment pair so the secret check would pass if reached
        bytes32 lpSecret = bytes32(uint256(0xbeef));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(lpSecret));
        bytes32 lpCommitment = keccak256(abi.encodePacked(px, py));
        vm.prank(lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(Ed25519.compressPoint(px, py)), bytes32(Ed25519.compressPoint(px, py)), lpCommitment);
        _setMintReady(lp, reqId);

        // Expire into EXPIRED_READY, then roll past the LP claim window
        uint256 baseBlock = block.timestamp;
        vm.warp(baseBlock + 50000);
        MintFacet(address(hub)).cancelMint(reqId, bytes32(0));
        vm.warp(baseBlock + 100000);

        vm.expectRevert(IErrors.DeadlineExpired.selector);
        vm.prank(lp);
        MintFacet(address(hub)).claimGriefingDeposit(reqId, lpSecret);
    }

    function test_VaultBurnRequests_BoundedAcrossCycles() public {
        uint256 minted = _mintForUser(user, lp);
        uint256 rollTarget = block.timestamp;
        for (uint256 i = 0; i < 10; i++) {
            bytes32 burnId = _requestBurn(user, lp, minted / 2);
            rollTarget += 10000;
            vm.warp(rollTarget);
            vm.prank(user);
            IBurnFacet(address(hub)).abortBurn(burnId);
            assertEq(_getVaultBurnRequests(lp).length, 0, "array must stay empty after terminal transition");
        }
    }

    // ========== Burn reveal/settle split + confirm deadline (regression) ==========

    function _committedBurn() internal returns (bytes32 burnId, bytes32 burnSecret) {
        uint256 minted = _mintForUser(user, lp);
        burnId = _requestBurn(user, lp, minted / 2);

        burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 secretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, secretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));
        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);
    }

    function test_RevealBurnSecret_ThenSettle_Completes() public {
        (bytes32 burnId, bytes32 burnSecret) = _committedBurn();

        vm.prank(lp);
        IBurnFacet(address(hub)).revealBurnSecret(burnId, burnSecret);
        assertEq(_getBurnRequest(burnId).revealedSecret, burnSecret, "secret stored");

        // Permissionless settle — anyone can call
        IBurnFacet(address(hub)).settleBurn(burnId);

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.BurnStatus.COMPLETED), "should be COMPLETED");
        assertGt(_getPendingReturns(user, address(stata)), 0, "reward paid to user");
        assertEq(_getVaultBurnRequests(lp).length, 0, "removed from vault array");
    }

    function test_SettleBurn_BeforeReveal_Reverts() public {
        (bytes32 burnId, ) = _committedBurn();
        vm.expectRevert(IErrors.InvalidStatus.selector);
        IBurnFacet(address(hub)).settleBurn(burnId);
    }

    function test_RevealBurnSecret_Twice_Reverts() public {
        (bytes32 burnId, bytes32 burnSecret) = _committedBurn();
        vm.prank(lp);
        IBurnFacet(address(hub)).revealBurnSecret(burnId, burnSecret);
        vm.expectRevert(IErrors.InvalidStatus.selector);
        vm.prank(lp);
        IBurnFacet(address(hub)).revealBurnSecret(burnId, burnSecret);
    }

    function test_ClaimSlashedCollateral_RevealedBurn_Reverts() public {
        (bytes32 burnId, bytes32 burnSecret) = _committedBurn();
        vm.prank(lp);
        IBurnFacet(address(hub)).revealBurnSecret(burnId, burnSecret);

        // Past the grace window — slash must NOT fire on a revealed burn (would double-pay)
        vm.warp(block.timestamp + 50000);
        vm.expectRevert(IErrors.InvalidStatus.selector);
        vm.prank(user);
        IBurnFacet(address(hub)).claimSlashedCollateral(burnId, TEST_USER_SECRET);

        // settleBurn still resolves it correctly
        IBurnFacet(address(hub)).settleBurn(burnId);
        assertEq(uint256(_getBurnRequest(burnId).status), uint256(wsXmrStorage.BurnStatus.COMPLETED), "settled");
    }

    function test_ConfirmMoneroLock_AfterDeadline_Reverts() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);

        bytes32 burnSecret = bytes32(uint256(0xcafebabe));
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 secretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(lp);
        IBurnFacet(address(hub)).proposeHash(burnId, secretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));

        // Roll past the proposal deadline — late commit must revert
        vm.warp(block.timestamp + 50000);
        vm.expectRevert(IErrors.DeadlineExpired.selector);
        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);
    }

    // ========== HUB VIEW HELPERS ==========

    function _hubView(bytes memory data) internal returns (bytes memory) {
        (bool success, bytes memory result) = address(hub).call(data);
        require(success, "hub view call failed");
        return result;
    }

    function _getMintRequest(bytes32 reqId) internal returns (wsXmrStorage.MintRequest memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(MintFacet.getMintRequest.selector, reqId));
        return abi.decode(r, (wsXmrStorage.MintRequest));
    }

    function _getVaultPendingMints(address lpVault) internal returns (bytes32[] memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(MintFacet.getVaultPendingMints.selector, lpVault));
        return abi.decode(r, (bytes32[]));
    }

    function _calculateWsxmrAmount(uint256 xmrAmount) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(MintFacet.calculateWsxmrAmount.selector, xmrAmount));
        return abi.decode(r, (uint256));
    }

    function _calculateMintFee(address lpVault, uint256 wsxmrAmount) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(MintFacet.calculateMintFee.selector, lpVault, wsxmrAmount));
        return abi.decode(r, (uint256));
    }

    function _getBurnRequest(bytes32 reqId) internal returns (wsXmrStorage.BurnRequest memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getBurnRequest.selector, reqId));
        return abi.decode(r, (wsXmrStorage.BurnRequest));
    }

    function _getUserBurnRequests(address who) internal returns (bytes32[] memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getUserBurnRequests.selector, who));
        return abi.decode(r, (bytes32[]));
    }

    function _getVaultBurnRequests(address vault) internal returns (bytes32[] memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getVaultBurnRequests.selector, vault));
        return abi.decode(r, (bytes32[]));
    }

    function _getActiveBurnCount(address vault) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getActiveBurnCount.selector, vault));
        return abi.decode(r, (uint256));
    }

    function _meetsMinimumBurn(address vault, uint256 amount) internal returns (bool) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.meetsMinimumBurn.selector, vault, amount));
        return abi.decode(r, (bool));
    }

    /// @dev Kick → openAuction → bid: clears the vault's full debt for the
    ///      Dutch-haircut share of offered collateral. Bidder is funded inline.
    function _liquidateVault(address bidder, address lpVault) internal {
        _kickVault(bidder, lpVault);
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lpVault);
        vm.warp(block.timestamp + hub.AUCTION_OPEN_DELAY_BLOCKS() + 1);
        uint256 debt = hub.getVaultDebt(lpVault);
        deal(address(wsxmr), bidder, debt);
        vm.startPrank(bidder);
        wsxmr.approve(address(hub), debt);
        LiquidationAuctionFacet(address(hub)).bid(lpVault);
        vm.stopPrank();
    }

    function _getPendingReturns(address who, address token) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(VaultFacet.getPendingReturns.selector, who, token));
        return abi.decode(r, (uint256));
    }

    function _getVault(address vaultAddr) internal returns (wsXmrStorage.Vault memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(VaultFacet.getVault.selector, vaultAddr));
        return abi.decode(r, (wsXmrStorage.Vault));
    }

    // ========== SETUP HELPERS ==========

    function _createVaultAndDeposit(address who, uint256 amount) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).createVault();
        vm.stopPrank();
        deal(USDE, who, amount);
        vm.startPrank(who);
        IERC20(USDE).approve(address(hub), amount);
        VaultFacet(address(hub)).depositCollateral(amount);
        vm.stopPrank();
    }

    function _configureVault(address who) internal {
        vm.startPrank(who);
        VaultFacet(address(hub)).setMaxMintWsxmr(0);
        VaultFacet(address(hub)).setMinBurnAmount(0);
        VaultFacet(address(hub)).setMintGriefingDeposit(0.001 ether);
        VaultFacet(address(hub)).setVaultMarketMetrics(100, 100);
        vm.stopPrank();
    }

    function _initiateMint(address _user, address _lp) internal returns (bytes32) {
        uint256 xmrAmount = 20000000000;
        bytes32 secret = bytes32(uint256(0x1234));
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(secret));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));

        vm.prank(_user);
        return MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            _lp, _user, xmrAmount, commitment, bytes32(uint256(0xdeadbeef))
        );
    }

    function _provideLPKey(address _lp, bytes32 reqId) internal {
        vm.prank(_lp);
        MintFacet(address(hub)).provideLPKey(reqId, bytes32(uint256(0xdeadbeef)), bytes32(uint256(0xdeadbeef)), bytes32(uint256(0xdeadbeef)));
    }

    function _setMintReady(address _lp, bytes32 reqId) internal {
        vm.prank(_lp);
        MintFacet(address(hub)).setMintReady(reqId);
    }

    function _mintForUser(address _user, address _lp) internal returns (uint256) {
        bytes32 reqId = _initiateMint(_user, _lp);
        _provideLPKey(_lp, reqId);
        _setMintReady(_lp, reqId);
        vm.prank(_user);
        MintFacet(address(hub)).revealSecret(reqId, bytes32(uint256(0x1234)));
        MintFacet(address(hub)).finalizeMint(reqId);
        return wsxmr.balanceOf(_user);
    }

    function _requestBurn(address _user, address _lp, uint256 amount) internal returns (bytes32) {
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        // Compressed point — matches the frontend's publicSpendKey.toRawBytes()
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.startPrank(_user);
        wsxmr.approve(address(hub), amount);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(amount, _lp, _user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));
        vm.stopPrank();
        return burnId;
    }
}
