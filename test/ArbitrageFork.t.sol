// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

import {Arbitrage} from "../contracts/Arbitrage.sol";
import {IMorpho} from "../contracts/interfaces/IMorpho.sol";
import {IStakingVault} from "../contracts/interfaces/IStakingVault.sol";

interface IVaultAdmin {
    function previewDeposit(uint256 assets_) external view returns (uint256);
    function previewRedeem(uint256 shares_) external view returns (uint256);
    function updateInstantWithdrawWhitelist(address account_, bool status_) external;
}

interface IGatewayAdmin {
    function previewDeposit(address tokenIn_, uint256 amountIn_) external view returns (uint256);
    function previewRedeem(address tokenOut_, uint256 peggedTokenIn_) external view returns (uint256);
    function addToInstantRedeemWhitelist(address account_) external;
    function removeFromInstantRedeemWhitelist(address account_) external;
}

/// @dev Pulls `amountIn_` and pays `amountOut_` from its own balance, at any price the test wants
contract StubRouter {
    using SafeERC20 for IERC20;

    function swap(IERC20 tokenIn_, uint256 amountIn_, IERC20 tokenOut_, uint256 amountOut_) external {
        tokenIn_.safeTransferFrom(msg.sender, address(this), amountIn_);
        tokenOut_.safeTransfer(msg.sender, amountOut_);
    }
}

contract StubSpender {
    using SafeERC20 for IERC20;

    function pull(IERC20 token_, address from_, uint256 amount_) external {
        token_.safeTransferFrom(from_, address(this), amount_);
    }
}

/// @dev Pulls the input through a different contract, which is the one with the approval
contract SplitRouter {
    using SafeERC20 for IERC20;

    function swap(StubSpender spender_, IERC20 tokenIn_, uint256 amountIn_, IERC20 tokenOut_, uint256 amountOut_)
        external
    {
        spender_.pull(tokenIn_, msg.sender, amountIn_);
        tokenOut_.safeTransfer(msg.sender, amountOut_);
    }
}

contract ReentrantRouter {
    function swap(Arbitrage arbitrage_) external {
        Arbitrage.SwapParams memory _buy;
        arbitrage_.buyAndRedeem(1, _buy, 0);
    }
}

abstract contract ArbitrageTestBase is Test {
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address constant GOVERNOR = 0x6649Ddb5c7e52348b73c8bBdD2A1cbA630b7AaEA;
    uint256 constant MIN_PROFIT_BPS = 30;

    IStakingVault constant SVUSD = IStakingVault(0x476310E34D2810f7d79C43A74E4D79405bd7a925);
    IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    uint256 constant AMOUNT = 1_000e6;
    uint256 constant PROFITABLE_SHARES = 1_000e18;

    address gateway;

    Arbitrage arbitrage;
    StubRouter router;

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address beneficiary = makeAddr("beneficiary");
    address stranger = makeAddr("stranger");

    function setUp() public {
        vm.createSelectFork(vm.envOr("ETHEREUM_RPC_URL", string("https://ethereum-rpc.publicnode.com")));

        router = new StubRouter();
        arbitrage = new Arbitrage(beneficiary, keeper, owner, MIN_PROFIT_BPS);
        gateway = arbitrage.VUSD().gateway();

        vm.startPrank(GOVERNOR);
        IVaultAdmin(address(SVUSD)).updateInstantWithdrawWhitelist(address(arbitrage), true);
        IGatewayAdmin(gateway).addToInstantRedeemWhitelist(address(arbitrage));
        vm.stopPrank();
    }

    function _swapParams(address target_, address approveTarget_, bytes memory data_)
        internal
        pure
        returns (Arbitrage.SwapParams memory)
    {
        return Arbitrage.SwapParams({
            target: target_, approveTarget: approveTarget_, swapCalldata: data_, minAmountOut: 0
        });
    }

    /// @dev Swap all of `AMOUNT` for `sharesOut_`
    function _buy(uint256 sharesOut_) internal returns (Arbitrage.SwapParams memory) {
        return _buy(AMOUNT, sharesOut_);
    }

    function _buy(uint256 amountIn_, uint256 sharesOut_) internal returns (Arbitrage.SwapParams memory) {
        deal(address(SVUSD), address(router), sharesOut_);
        return _swapParams(
            address(router), address(router), abi.encodeCall(StubRouter.swap, (USDC, amountIn_, SVUSD, sharesOut_))
        );
    }

    function _execute(Arbitrage.SwapParams memory buy_, uint256 minProfit_) internal returns (uint256) {
        vm.prank(keeper);
        return arbitrage.buyAndRedeem(AMOUNT, buy_, minProfit_);
    }

    function _expectedProfit(uint256 shares_) internal view returns (uint256) {
        uint256 _pegged = IVaultAdmin(address(SVUSD)).previewRedeem(shares_);
        return IGatewayAdmin(gateway).previewRedeem(address(USDC), _pegged) - AMOUNT;
    }

    function _updateMinProfitBps(uint256 bps_) internal {
        vm.prank(owner);
        arbitrage.updateMinProfitBps(bps_);
    }
}

contract ArbitrageForkTest is ArbitrageTestBase {
    /*//////////////////////////////////////////////////////////////
                             BUY AND REDEEM
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_sendsProfitToBeneficiary() public {
        // given
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);
        uint256 _expected = _expectedProfit(PROFITABLE_SHARES);

        // when
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.ArbitrageExecuted(Arbitrage.Direction.BuyAndRedeem, AMOUNT, _expected);
        uint256 _profit = _execute(_params, 0);

        // then
        assertGt(_profit, 0);
        assertEq(_profit, _expected);
        assertEq(USDC.balanceOf(beneficiary), _expected);
    }

    function test_buyAndRedeem_leavesNoTokensOrApprovals() public {
        // when: the router pulls less than the approved amount
        _execute(_buy(AMOUNT - 1, PROFITABLE_SHARES), 0);

        // then
        assertEq(USDC.balanceOf(address(arbitrage)), 0);
        assertEq(SVUSD.balanceOf(address(arbitrage)), 0);
        assertEq(arbitrage.VUSD().balanceOf(address(arbitrage)), 0);
        assertEq(USDC.allowance(address(arbitrage), address(router)), 0);
        assertEq(USDC.allowance(address(arbitrage), address(MORPHO)), 0);
    }

    function test_buyAndRedeem_doesNotSendExistingBalanceToBeneficiary() public {
        // given
        deal(address(USDC), address(arbitrage), 123);

        // when
        uint256 _profit = _execute(_buy(PROFITABLE_SHARES), 0);

        // then
        assertEq(USDC.balanceOf(beneficiary), _profit);
        assertEq(USDC.balanceOf(address(arbitrage)), 123);
    }

    function test_buyAndRedeem_supportsDifferentApproveTarget() public {
        // given
        StubSpender _spender = new StubSpender();
        SplitRouter _splitRouter = new SplitRouter();
        deal(address(SVUSD), address(_splitRouter), PROFITABLE_SHARES);
        bytes memory _data = abi.encodeCall(SplitRouter.swap, (_spender, USDC, AMOUNT, SVUSD, PROFITABLE_SHARES));

        // when
        uint256 _profit = _execute(_swapParams(address(_splitRouter), address(_spender), _data), 0);

        // then
        assertGt(_profit, 0);
        assertEq(USDC.allowance(address(arbitrage), address(_spender)), 0);
    }

    function test_buyAndRedeem_usesCurrentBeneficiary() public {
        // given
        vm.prank(owner);
        arbitrage.updateBeneficiary(stranger);

        // when
        uint256 _profit = _execute(_buy(PROFITABLE_SHARES), 0);

        // then
        assertEq(USDC.balanceOf(stranger), _profit);
        assertEq(USDC.balanceOf(beneficiary), 0);
    }

    function testFuzz_buyAndRedeem_neverLowersBalance(uint256 amountIn_, uint256 shares_, uint256 balance_) public {
        // given: an existing balance that a losing trade could consume
        amountIn_ = bound(amountIn_, 0, AMOUNT);
        shares_ = bound(shares_, 0, PROFITABLE_SHARES);
        balance_ = bound(balance_, 0, AMOUNT);
        _updateMinProfitBps(0);
        deal(address(USDC), address(arbitrage), balance_);
        Arbitrage.SwapParams memory _params = _buy(amountIn_, shares_);

        // when
        vm.prank(keeper);
        try arbitrage.buyAndRedeem(AMOUNT, _params, 0) {} catch {}

        // then
        assertEq(USDC.balanceOf(address(arbitrage)), balance_);
    }

    /*//////////////////////////////////////////////////////////////
                              PROFIT FLOORS
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_acceptsProfitAtMinProfit() public {
        // given
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);
        uint256 _expected = _expectedProfit(PROFITABLE_SHARES);

        // when
        uint256 _profit = _execute(_params, _expected);

        // then
        assertEq(_profit, _expected);
    }

    function test_buyAndRedeem_revertsIfProfitIsBelowMinProfit() public {
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);
        uint256 _expected = _expectedProfit(PROFITABLE_SHARES);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _expected, _expected + 1));
        _execute(_params, _expected + 1);
    }

    function test_buyAndRedeem_revertsIfProfitIsBelowMinProfitBps() public {
        _updateMinProfitBps(5_000);
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);
        uint256 _expected = _expectedProfit(PROFITABLE_SHARES);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _expected, AMOUNT / 2));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfLossWouldUseExistingBalance() public {
        // given
        _updateMinProfitBps(0);
        deal(address(USDC), address(arbitrage), AMOUNT);
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES / 2);
        uint256 _pegged = IVaultAdmin(address(SVUSD)).previewRedeem(PROFITABLE_SHARES / 2);
        uint256 _redeemed = IGatewayAdmin(gateway).previewRedeem(address(USDC), _pegged);

        // then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _redeemed, AMOUNT));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfSharesAreBelowMinAmountOut() public {
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);
        _params.minAmountOut = PROFITABLE_SHARES + 1;

        vm.expectRevert(
            abi.encodeWithSelector(Arbitrage.InsufficientOutput.selector, PROFITABLE_SHARES, PROFITABLE_SHARES + 1)
        );
        _execute(_params, 0);
    }

    /*//////////////////////////////////////////////////////////////
                              ACCESS CONTROL
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_revertsIfNotWhitelistedOnVault() public {
        vm.prank(GOVERNOR);
        IVaultAdmin(address(SVUSD)).updateInstantWithdrawWhitelist(address(arbitrage), false);
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);

        vm.expectRevert(abi.encodeWithSignature("CooldownEnabled()"));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfNotWhitelistedOnGateway() public {
        vm.prank(GOVERNOR);
        IGatewayAdmin(gateway).removeFromInstantRedeemWhitelist(address(arbitrage));
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);

        vm.expectRevert(abi.encodeWithSignature("CallerNotWhitelisted(address)", address(arbitrage)));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfCallerIsNotKeeper() public {
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);

        vm.prank(owner);
        vm.expectRevert(Arbitrage.CallerIsNotKeeper.selector);
        arbitrage.buyAndRedeem(AMOUNT, _params, 0);
    }

    function test_onMorphoFlashLoan_revertsIfCallerIsNotMorpho() public {
        vm.prank(keeper);
        vm.expectRevert(Arbitrage.CallerIsNotMorpho.selector);
        arbitrage.onMorphoFlashLoan(AMOUNT, "");
    }

    /*//////////////////////////////////////////////////////////////
                               SWAP SAFETY
    //////////////////////////////////////////////////////////////*/

    function _protectedTargets() private view returns (address[6] memory) {
        return [address(SVUSD), address(arbitrage.VUSD()), address(USDC), gateway, address(MORPHO), address(arbitrage)];
    }

    function test_buyAndRedeem_revertsIfTargetIsProtected() public {
        address[6] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_swapParams(_targets[i], address(router), ""), 0);
        }
    }

    function test_buyAndRedeem_revertsIfApproveTargetIsProtected() public {
        address[6] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_swapParams(address(router), _targets[i], ""), 0);
        }
    }

    function test_buyAndRedeem_revertsIfAmountIsZero() public {
        Arbitrage.SwapParams memory _params = _buy(PROFITABLE_SHARES);

        vm.prank(keeper);
        vm.expectRevert(Arbitrage.AmountIsZero.selector);
        arbitrage.buyAndRedeem(0, _params, 0);
    }

    function test_buyAndRedeem_revertsOnReentrancy() public {
        // given: the router is a keeper, so that the call gets to the reentrancy guard
        ReentrantRouter _reentrant = new ReentrantRouter();
        vm.prank(owner);
        arbitrage.addKeeper(address(_reentrant));
        bytes memory _data = abi.encodeCall(ReentrantRouter.swap, (arbitrage));

        // then
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        _execute(_swapParams(address(_reentrant), address(_reentrant), _data), 0);
    }

    /*//////////////////////////////////////////////////////////////
                              MINT AND SELL
    //////////////////////////////////////////////////////////////*/

    function _mintedShares() private view returns (uint256) {
        uint256 _pegged = IGatewayAdmin(gateway).previewDeposit(address(USDC), AMOUNT);
        return IVaultAdmin(address(SVUSD)).previewDeposit(_pegged);
    }

    /// @dev Sell `shares_` for `amountOut_`
    function _sell(uint256 shares_, uint256 amountOut_) private returns (Arbitrage.SwapParams memory) {
        deal(address(USDC), address(router), amountOut_);
        return _swapParams(
            address(router), address(router), abi.encodeCall(StubRouter.swap, (SVUSD, shares_, USDC, amountOut_))
        );
    }

    function _mintAndSell(Arbitrage.SwapParams memory sell_, uint256 minProfit_) private returns (uint256) {
        vm.prank(keeper);
        return arbitrage.mintAndSell(AMOUNT, sell_, minProfit_);
    }

    function test_mintAndSell_sendsProfitToBeneficiary() public {
        // given
        uint256 _expected = AMOUNT / 20;
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), AMOUNT + _expected);

        // when
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.ArbitrageExecuted(Arbitrage.Direction.MintAndSell, AMOUNT, _expected);
        uint256 _profit = _mintAndSell(_params, _expected);

        // then
        assertEq(_profit, _expected);
        assertEq(USDC.balanceOf(beneficiary), _expected);
    }

    function test_mintAndSell_leavesNoTokensOrApprovals() public {
        // when
        _mintAndSell(_sell(_mintedShares(), AMOUNT * 2), 0);

        // then
        assertEq(USDC.balanceOf(address(arbitrage)), 0);
        assertEq(SVUSD.balanceOf(address(arbitrage)), 0);
        assertEq(arbitrage.VUSD().balanceOf(address(arbitrage)), 0);
        assertEq(USDC.allowance(address(arbitrage), gateway), 0);
        assertEq(USDC.allowance(address(arbitrage), address(MORPHO)), 0);
        assertEq(arbitrage.VUSD().allowance(address(arbitrage), address(SVUSD)), 0);
    }

    function test_mintAndSell_keepsUnsoldSharesForSweep() public {
        // given
        uint256 _unsold = 100;

        // when
        _mintAndSell(_sell(_mintedShares() - _unsold, AMOUNT * 2), 0);

        // then
        assertEq(SVUSD.balanceOf(address(arbitrage)), _unsold);
        assertEq(SVUSD.allowance(address(arbitrage), address(router)), 0);
    }

    function test_mintAndSell_doesNotNeedWhitelist() public {
        // given
        vm.startPrank(GOVERNOR);
        IVaultAdmin(address(SVUSD)).updateInstantWithdrawWhitelist(address(arbitrage), false);
        IGatewayAdmin(gateway).removeFromInstantRedeemWhitelist(address(arbitrage));
        vm.stopPrank();

        // when
        uint256 _profit = _mintAndSell(_sell(_mintedShares(), AMOUNT * 2), 0);

        // then
        assertEq(_profit, AMOUNT);
    }

    function test_mintAndSell_revertsIfSaleUsesExistingShares() public {
        // given
        uint256 _minted = _mintedShares();
        deal(address(SVUSD), address(arbitrage), _minted);
        Arbitrage.SwapParams memory _params = _sell(_minted + 1, AMOUNT * 2);

        // then
        vm.expectRevert(
            abi.encodeWithSignature(
                "ERC20InsufficientAllowance(address,uint256,uint256)", address(router), _minted, _minted + 1
            )
        );
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfProfitIsBelowMinProfit() public {
        uint256 _amountOut = AMOUNT + AMOUNT / 20;
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), _amountOut);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, AMOUNT / 20, AMOUNT / 20 + 1));
        _mintAndSell(_params, AMOUNT / 20 + 1);
    }

    function test_mintAndSell_revertsIfProfitIsBelowMinProfitBps() public {
        _updateMinProfitBps(1_000);
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), AMOUNT + AMOUNT / 20);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, AMOUNT / 20, AMOUNT / 10));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfLossWouldUseExistingBalance() public {
        // given
        _updateMinProfitBps(0);
        deal(address(USDC), address(arbitrage), AMOUNT);
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), AMOUNT / 2);

        // then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, AMOUNT / 2, AMOUNT));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfOutputIsBelowMinAmountOut() public {
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), AMOUNT * 2);
        _params.minAmountOut = AMOUNT * 2 + 1;

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientOutput.selector, AMOUNT * 2, AMOUNT * 2 + 1));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfTargetIsProtected() public {
        address[6] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _mintAndSell(_swapParams(_targets[i], address(router), ""), 0);
        }
    }

    function test_mintAndSell_revertsIfCallerIsNotKeeper() public {
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), AMOUNT * 2);

        vm.prank(owner);
        vm.expectRevert(Arbitrage.CallerIsNotKeeper.selector);
        arbitrage.mintAndSell(AMOUNT, _params, 0);
    }

    function test_mintAndSell_revertsOnReentrancy() public {
        // given: the router is a keeper, so that the call gets to the reentrancy guard
        ReentrantRouter _reentrant = new ReentrantRouter();
        vm.prank(owner);
        arbitrage.addKeeper(address(_reentrant));
        bytes memory _data = abi.encodeCall(ReentrantRouter.swap, (arbitrage));

        // then
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        _mintAndSell(_swapParams(address(_reentrant), address(_reentrant), _data), 0);
    }

    function testFuzz_mintAndSell_neverLowersBalances(uint256 sold_, uint256 amountOut_, uint256 balance_) public {
        // given
        uint256 _minted = _mintedShares();
        sold_ = bound(sold_, 0, 2 * _minted);
        amountOut_ = bound(amountOut_, 0, 2 * AMOUNT);
        balance_ = bound(balance_, 0, AMOUNT);
        _updateMinProfitBps(0);
        deal(address(USDC), address(arbitrage), balance_);
        deal(address(SVUSD), address(arbitrage), _minted);
        Arbitrage.SwapParams memory _params = _sell(sold_, amountOut_);

        // when
        vm.prank(keeper);
        try arbitrage.mintAndSell(AMOUNT, _params, 0) {} catch {}

        // then
        assertEq(USDC.balanceOf(address(arbitrage)), balance_);
        assertGe(SVUSD.balanceOf(address(arbitrage)), _minted);
    }

    /*//////////////////////////////////////////////////////////////
                                  ADMIN
    //////////////////////////////////////////////////////////////*/

    function test_constructor_revertsIfAddressIsZero() public {
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(address(0), keeper, owner, 0);
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(beneficiary, address(0), owner, 0);
    }

    function test_keepers_addAndRemove() public {
        vm.startPrank(owner);

        arbitrage.addKeeper(stranger);
        assertTrue(arbitrage.isKeeper(stranger));
        assertEq(arbitrage.getKeepers().length, 2);

        arbitrage.removeKeeper(stranger);
        assertFalse(arbitrage.isKeeper(stranger));
    }

    function test_addKeeper_revertsIfAlreadyAdded() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.KeeperAlreadyAdded.selector, keeper));
        arbitrage.addKeeper(keeper);
    }

    function test_removeKeeper_revertsIfNotFound() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.KeeperNotFound.selector, stranger));
        arbitrage.removeKeeper(stranger);
    }

    function test_updateMinProfitBps_revertsIfAboveMax() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 10_001));
        arbitrage.updateMinProfitBps(10_001);
    }

    function test_sweep_sendsTokens() public {
        deal(address(USDC), address(arbitrage), 100);

        vm.prank(owner);
        arbitrage.sweep(USDC, stranger, 40);

        assertEq(USDC.balanceOf(stranger), 40);
        assertEq(USDC.balanceOf(address(arbitrage)), 60);
    }

    function test_adminFunctions_revertIfCallerIsNotOwner() public {
        bytes[5] memory _calls = [
            abi.encodeCall(Arbitrage.addKeeper, (stranger)),
            abi.encodeCall(Arbitrage.removeKeeper, (keeper)),
            abi.encodeCall(Arbitrage.updateBeneficiary, (stranger)),
            abi.encodeCall(Arbitrage.updateMinProfitBps, (0)),
            abi.encodeCall(Arbitrage.sweep, (USDC, stranger, 0))
        ];
        for (uint256 i; i < _calls.length; ++i) {
            vm.prank(keeper);
            (bool _success, bytes memory _result) = address(arbitrage).call(_calls[i]);

            assertFalse(_success);
            assertEq(_result, abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        }
    }
}
