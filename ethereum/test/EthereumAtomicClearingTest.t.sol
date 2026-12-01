// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IBurnFacet} from "../contracts/interfaces/facets/IBurnFacet.sol";
import {EthereumMockTestBase} from "./EthereumTestBase.sol";
import {wsXmrStorage} from "../contracts/core/wsXmrStorage.sol";
import {VaultFacet} from "../contracts/facets/VaultFacet.sol";
import {MintFacet} from "../contracts/facets/MintFacet.sol";
import {LiquidationAuctionFacet} from "../contracts/facets/LiquidationAuctionFacet.sol";
import {BurnSettlementFacet} from "../contracts/facets/BurnSettlementFacet.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ed25519} from "../contracts/Ed25519.sol";
import {IErrors} from "../contracts/interfaces/IErrors.sol";

/// @notice Regression coverage for the oracle-free v2 invariants added on top
///         of the legacy swap surface: secret-revealing burn refunds, hard LP
///         debt caps, post-reveal mint atomicity, and inter-LP clearing claims.
contract EthereumAtomicClearingTest is EthereumMockTestBase {
    address attacker = makeAddr("attacker");
    address lp2 = makeAddr("lp2");

    bytes32 constant TEST_USER_SECRET = bytes32(uint256(0xdeadbeef));
    bytes32 constant TEST_MINT_SECRET = bytes32(uint256(0x1234));
    bytes32 constant TEST_BURN_SECRET = bytes32(uint256(0xcafebabe));

    function setUp() public override {
        super.setUp();
        vm.deal(attacker, 1000 ether);
        vm.deal(lp2, 1000 ether);

        _createVaultAndDeposit(lp, 100 ether);
        _configureVault(lp);
        _createVaultAndDeposit(lp2, 100 ether);
        _configureVault(lp2);
    }

    function test_RefundCommittedBurn_RevealsUserSecretAndRestoresWsxmr() public {
        uint256 minted = _mintForUser(user, lp);
        uint256 burnAmount = minted / 2;
        bytes32 burnId = _requestBurn(user, lp, burnAmount);
        _proposeAndConfirmBurn(lp, burnId, TEST_BURN_SECRET);

        uint256 balanceBeforeRefund = wsxmr.balanceOf(user);
        assertEq(balanceBeforeRefund, minted - burnAmount, "request burn should lock/burn user wsXMR");

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        vm.warp(req.deadline + hub.BURN_FINALIZE_GRACE_BLOCKS() + 1);

        vm.prank(user);
        IBurnFacet(address(hub)).refundCommittedBurn(burnId, TEST_USER_SECRET);

        assertEq(wsxmr.balanceOf(user), minted, "refund must restore the user's wsXMR");
        wsXmrStorage.BurnRequest memory afterRefund = _getBurnRequest(burnId);
        assertEq(uint256(afterRefund.status), uint256(wsXmrStorage.BurnStatus.CANCELLED), "refund must cancel the burn");
        assertEq(_getPendingReturns(user, USDE), 0, "atomic refund must not become a collateral payout");
    }

    function test_RefundCommittedBurn_RejectsWrongUserSecret() public {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestBurn(user, lp, minted / 2);
        _proposeAndConfirmBurn(lp, burnId, TEST_BURN_SECRET);

        wsXmrStorage.BurnRequest memory req = _getBurnRequest(burnId);
        vm.warp(req.deadline + hub.BURN_FINALIZE_GRACE_BLOCKS() + 1);

        vm.prank(user);
        vm.expectRevert(IErrors.InvalidUserSecret.selector);
        IBurnFacet(address(hub)).refundCommittedBurn(burnId, bytes32(uint256(0xbad)));
    }

    function test_MaxDebtCap_BlocksNewMintButNotRepaymentBurn() public {
        _mintForUser(user, lp);

        // The canonical mint helper uses 0.02 XMR => 2e6 wsXMR gross obligation.
        vm.prank(lp);
        VaultFacet(address(hub)).setMaxDebtWsxmr(3e6);

        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(TEST_MINT_SECRET));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        vm.prank(user);
        vm.expectRevert(IErrors.InvalidValue.selector);
        MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, 20000000000, commitment, bytes32(uint256(0xdeadbeef))
        );

        // Repayment/redemption remains valid even when new issuance is capped.
        uint256 userBalance = wsxmr.balanceOf(user);
        bytes32 burnId = _requestBurn(user, lp, userBalance / 2);
        assertTrue(burnId != bytes32(0), "capped vault must still accept repayment burns");

        vm.prank(lp);
        VaultFacet(address(hub)).setMaxDebtWsxmr(4e6);
        vm.prank(user);
        bytes32 mintId = MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            lp, user, 20000000000, commitment, bytes32(uint256(0xdeadbeef))
        );
        assertTrue(mintId != bytes32(0), "raising the cap must allow issuance again");
    }

    function test_CrossLPBurn_CreatesClearingClaimAndPreservesIssuerObligation() public {
        uint256 minted = _mintForUser(user, lp);
        uint256 burnAmount = minted / 2;
        uint256 issuerObligationBefore = _getTotalObligations(lp);
        assertGt(issuerObligationBefore, 0, "issuer should have public obligation");

        bytes32 burnId = _requestCrossBurn(user, lp2, lp, burnAmount);
        _proposeAndConfirmBurn(lp2, burnId, TEST_BURN_SECRET);
        vm.prank(lp2);
        IBurnFacet(address(hub)).finalizeBurn(burnId, TEST_BURN_SECRET);

        bytes32[] memory issuerClaims = _getIssuerInterLPClaims(lp);
        assertEq(issuerClaims.length, 1, "issuer should have one clearing claim");
        wsXmrStorage.InterLPClaim memory claim = _getInterLPClaim(issuerClaims[0]);
        assertEq(claim.issuerVault, lp, "claim issuer");
        assertEq(claim.claimantVault, lp2, "claim claimant");
        assertApproxEqAbs(claim.wsxmrAmount, burnAmount, 2, "claim should track the redeemed amount");

        wsXmrStorage.Vault memory issuer = _getVault(lp);
        wsXmrStorage.Vault memory claimant = _getVault(lp2);
        assertGt(issuer.interLPPayableTotal, 0, "issuer payable should be nonzero");
        assertEq(claimant.interLPReceivableTotal, issuer.interLPPayableTotal, "receivable should mirror payable");

        // Supply-side debt fell, but the issuer's total obligation did not disappear:
        // public debt was transformed into an inter-LP settlement obligation.
        uint256 issuerObligationAfter = _getTotalObligations(lp);
        assertApproxEqAbs(issuerObligationAfter, issuerObligationBefore, 2, "clearing must preserve total issuer obligation");
    }

    function test_InterLPClaim_ClaimantCanConfirmSettlement() public {
        bytes32 claimId = _createSettledCrossLPClaim();

        vm.prank(lp2);
        BurnSettlementFacet(address(hub)).confirmInterLPClaimSettled(claimId);

        wsXmrStorage.InterLPClaim memory claim = _getInterLPClaim(claimId);
        assertTrue(claim.settled, "claim should be settled");
        assertEq(_getVault(lp).interLPPayableTotal, 0, "issuer payable should clear");
        assertEq(_getVault(lp2).interLPReceivableTotal, 0, "claimant receivable should clear");
    }

    function test_InterLPClaim_CollateralClaimAfterDeadlinePaysClaimant() public {
        bytes32 claimId = _createSettledCrossLPClaim();
        wsXmrStorage.InterLPClaim memory beforeClaim = _getInterLPClaim(claimId);

        vm.warp(beforeClaim.deadline + 1);
        uint256 pendingBefore = _getPendingReturns(lp2, USDE);
        vm.prank(lp2);
        BurnSettlementFacet(address(hub)).claimInterLPCollateral(claimId);
        uint256 pendingAfter = _getPendingReturns(lp2, USDE);

        wsXmrStorage.InterLPClaim memory claim = _getInterLPClaim(claimId);
        assertTrue(claim.collateralClaimed, "claim should be marked collateral-claimed");
        assertGt(pendingAfter, pendingBefore, "claimant should receive issuer collateral insurance");
        assertEq(_getVault(lp).interLPPayableTotal, 0, "issuer payable should clear after insurance payout");
        assertEq(_getVault(lp2).interLPReceivableTotal, 0, "claimant receivable should clear after insurance payout");
    }

    function test_PostRevealMint_CompletesEvenAfterAuctionNonceBump() public {
        // Existing debt makes the vault kickable; the second mint is the atomic one under test.
        _mintForUser(user, lp);
        bytes32 reqId = _initiateMint(user, lp);
        _provideLPKey(lp, reqId);
        _setMintReady(lp, reqId);

        vm.prank(user);
        MintFacet(address(hub)).revealSecret(reqId, TEST_MINT_SECRET);

        _kickVault(attacker, lp);
        vm.warp(block.timestamp + hub.KICK_GRACE_BLOCKS() + 1);
        LiquidationAuctionFacet(address(hub)).openAuction(lp);

        uint256 balanceBefore = wsxmr.balanceOf(user);
        MintFacet(address(hub)).finalizeMint(reqId);
        assertGt(wsxmr.balanceOf(user), balanceBefore, "post-reveal mint must complete despite liquidation nonce bump");

        wsXmrStorage.MintRequest memory req = _getMintRequest(reqId);
        assertEq(uint256(req.status), uint256(wsXmrStorage.MintStatus.COMPLETED), "mint should complete");
    }

    // ========== FLOW HELPERS ==========

    function _createSettledCrossLPClaim() internal returns (bytes32 claimId) {
        uint256 minted = _mintForUser(user, lp);
        bytes32 burnId = _requestCrossBurn(user, lp2, lp, minted / 2);
        _proposeAndConfirmBurn(lp2, burnId, TEST_BURN_SECRET);
        vm.prank(lp2);
        IBurnFacet(address(hub)).finalizeBurn(burnId, TEST_BURN_SECRET);
        bytes32[] memory issuerClaims = _getIssuerInterLPClaims(lp);
        assertEq(issuerClaims.length, 1, "expected one issuer claim");
        return issuerClaims[0];
    }

    function _proposeAndConfirmBurn(address performer, bytes32 burnId, bytes32 burnSecret) internal {
        (uint256 bpx, uint256 bpy) = Ed25519.scalarMultBase(uint256(burnSecret));
        bytes32 burnSecretHash = keccak256(abi.encodePacked(bpx, bpy));
        vm.prank(performer);
        IBurnFacet(address(hub)).proposeHash(burnId, burnSecretHash, bytes32(Ed25519.compressPoint(bpx, bpy)), bytes32(uint256(0x2222)));
        vm.prank(user);
        IBurnFacet(address(hub)).confirmMoneroLock(burnId);
    }

    function _requestCrossBurn(address _user, address performer, address issuer, uint256 amount) internal returns (bytes32) {
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.startPrank(_user);
        wsxmr.approve(address(hub), amount);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurnWithIssuer(
            amount,
            performer,
            issuer,
            _user,
            bytes32(uint256(1)),
            userPubKey,
            bytes32(uint256(3))
        );
        vm.stopPrank();
        return burnId;
    }

    // ========== BASE HELPERS ==========

    function _hubView(bytes memory data) internal returns (bytes memory) {
        (bool success, bytes memory result) = address(hub).call(data);
        require(success, "hub view call failed");
        return result;
    }


    function _getTotalObligations(address vault) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(VaultFacet.getTotalObligations.selector, vault));
        return abi.decode(r, (uint256));
    }

    function _getIssuerInterLPClaims(address vault) internal returns (bytes32[] memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getIssuerInterLPClaims.selector, vault));
        return abi.decode(r, (bytes32[]));
    }

    function _getInterLPClaim(bytes32 claimId) internal returns (wsXmrStorage.InterLPClaim memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getInterLPClaim.selector, claimId));
        return abi.decode(r, (wsXmrStorage.InterLPClaim));
    }

    function _getBurnRequest(bytes32 reqId) internal returns (wsXmrStorage.BurnRequest memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(IBurnFacet.getBurnRequest.selector, reqId));
        return abi.decode(r, (wsXmrStorage.BurnRequest));
    }

    function _getMintRequest(bytes32 reqId) internal returns (wsXmrStorage.MintRequest memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(MintFacet.getMintRequest.selector, reqId));
        return abi.decode(r, (wsXmrStorage.MintRequest));
    }

    function _getVault(address vaultAddr) internal returns (wsXmrStorage.Vault memory) {
        bytes memory r = _hubView(abi.encodeWithSelector(VaultFacet.getVault.selector, vaultAddr));
        return abi.decode(r, (wsXmrStorage.Vault));
    }

    function _getPendingReturns(address who, address token) internal returns (uint256) {
        bytes memory r = _hubView(abi.encodeWithSelector(VaultFacet.getPendingReturns.selector, who, token));
        return abi.decode(r, (uint256));
    }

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
        (uint256 px, uint256 py) = Ed25519.scalarMultBase(uint256(TEST_MINT_SECRET));
        bytes32 commitment = keccak256(abi.encodePacked(px, py));
        vm.prank(_user);
        return MintFacet(address(hub)).initiateMint{value: 0.001 ether}(
            _lp, _user, 20000000000, commitment, bytes32(uint256(0xdeadbeef))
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
        MintFacet(address(hub)).revealSecret(reqId, TEST_MINT_SECRET);
        MintFacet(address(hub)).finalizeMint(reqId);
        return wsxmr.balanceOf(_user);
    }

    function _requestBurn(address _user, address _lp, uint256 amount) internal returns (bytes32) {
        (uint256 upkx, uint256 upky) = Ed25519.scalarMultBase(uint256(TEST_USER_SECRET));
        bytes32 userPubKey = bytes32(Ed25519.compressPoint(upkx, upky));
        vm.startPrank(_user);
        wsxmr.approve(address(hub), amount);
        bytes32 burnId = IBurnFacet(address(hub)).requestBurn(amount, _lp, _user, bytes32(uint256(1)), userPubKey, bytes32(uint256(3)));
        vm.stopPrank();
        return burnId;
    }
}
