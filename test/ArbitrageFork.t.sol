// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

import {Arbitrage} from "../contracts/Arbitrage.sol";
import {IMorpho} from "../contracts/interfaces/IMorpho.sol";
import {IPeggedToken} from "../contracts/interfaces/IPeggedToken.sol";
import {IStakingVault} from "../contracts/interfaces/IStakingVault.sol";
import {IWETH} from "../contracts/interfaces/IWETH.sol";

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
    function swap(Arbitrage arbitrage_, IStakingVault stakingVault_, IERC20 underlying_) external {
        Arbitrage.SwapParams memory _buy;
        arbitrage_.buyAndRedeem(stakingVault_, underlying_, 1, _buy, 0, _buy);
    }
}

/// @dev Profit swap: pulls `amountIn_` (or all it may, when 0) and pays `RATE` WETH per unit, from its own balance
contract ProfitRouter {
    using SafeERC20 for IERC20;

    uint256 public constant RATE = 1e9;

    function swap(IERC20 tokenIn_, uint256 amountIn_, IERC20 weth_) external {
        if (amountIn_ == 0) amountIn_ = tokenIn_.allowance(msg.sender, address(this));
        tokenIn_.safeTransferFrom(msg.sender, address(this), amountIn_);
        weth_.safeTransfer(msg.sender, amountIn_ * RATE);
    }
}

abstract contract ArbitrageTestBase is Test {
    IMorpho constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    IWETH constant WETH = IWETH(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
    uint256 constant MIN_PROFIT_BPS = 30;
    uint256 constant TIP_BPS = 2_000;

    IStakingVault stakingVault;
    /// @dev The other product's vault, also listed, so that each test runs with more than one vault
    IStakingVault otherVault;
    IERC20 underlying;
    address gateway;
    uint256 amount;
    uint256 profitableShares;

    Arbitrage arbitrage;
    StubRouter router;
    ProfitRouter profitRouter;

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address beneficiary = makeAddr("beneficiary");
    address stranger = makeAddr("stranger");
    address builder = makeAddr("builder");

    function _configure() internal virtual;

    function setUp() public {
        vm.createSelectFork(vm.envOr("ETHEREUM_RPC_URL", string("https://ethereum-rpc.publicnode.com")));
        _configure();

        router = new StubRouter();
        profitRouter = new ProfitRouter();
        deal(address(WETH), address(profitRouter), 1e30);
        vm.deal(address(WETH), 1e30); // backs the dealt WETH, so that withdrawals work
        vm.coinbase(builder);
        arbitrage = new Arbitrage(_vaults(), MORPHO, WETH, beneficiary, keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
        gateway = _peggedToken().gateway();

        vm.prank(_vaultOwner());
        IVaultAdmin(address(stakingVault)).updateInstantWithdrawWhitelist(address(arbitrage), true);
        vm.prank(_gatewayOwner());
        IGatewayAdmin(gateway).addToInstantRedeemWhitelist(address(arbitrage));
    }

    function _vaults() internal view returns (IStakingVault[] memory _list) {
        _list = new IStakingVault[](2);
        _list[0] = stakingVault;
        _list[1] = otherVault;
    }

    function _peggedToken() internal view returns (IPeggedToken) {
        return IPeggedToken(stakingVault.asset());
    }

    /// @dev Read on-chain, so that the tests keep working when ownership moves
    function _vaultOwner() internal view returns (address) {
        return Ownable(address(stakingVault)).owner();
    }

    function _gatewayOwner() internal view returns (address) {
        return Ownable(gateway).owner();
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

    /// @dev Swap all of `amount` for `sharesOut_`
    function _buy(uint256 sharesOut_) internal returns (Arbitrage.SwapParams memory) {
        return _buy(amount, sharesOut_);
    }

    function _buy(uint256 amountIn_, uint256 sharesOut_) internal returns (Arbitrage.SwapParams memory) {
        deal(address(stakingVault), address(router), sharesOut_);
        return _swapParams(
            address(router),
            address(router),
            abi.encodeCall(StubRouter.swap, (underlying, amountIn_, stakingVault, sharesOut_))
        );
    }

    function _execute(Arbitrage.SwapParams memory buy_, uint256 minProfit_) internal returns (uint256) {
        return _execute(buy_, minProfit_, _profitSwap());
    }

    function _execute(Arbitrage.SwapParams memory buy_, uint256 minProfit_, Arbitrage.SwapParams memory profitSwap_)
        internal
        returns (uint256)
    {
        vm.prank(keeper);
        return arbitrage.buyAndRedeem(stakingVault, underlying, amount, buy_, minProfit_, profitSwap_);
    }

    /// @dev Swap all of the profit to WETH
    function _profitSwap() internal view returns (Arbitrage.SwapParams memory) {
        return _profitSwap(0);
    }

    function _profitSwap(uint256 amountIn_) internal view returns (Arbitrage.SwapParams memory) {
        return _swapParams(
            address(profitRouter),
            address(profitRouter),
            abi.encodeCall(ProfitRouter.swap, (underlying, amountIn_, IERC20(address(WETH))))
        );
    }

    function _wethFor(uint256 profit_) internal pure returns (uint256) {
        return profit_ * 1e9;
    }

    function _tipOf(uint256 wethOut_) internal view returns (uint256) {
        return Math.mulDiv(wethOut_, arbitrage.tipBps(), 10_000);
    }

    /// @dev Asserts the payout of a fully swapped `profit_` to `to_`
    function _assertPayout(address to_, uint256 profit_) internal view {
        uint256 _weth = _wethFor(profit_);
        assertEq(underlying.balanceOf(to_), 0);
        assertEq(WETH.balanceOf(to_), _weth - _tipOf(_weth));
        assertEq(builder.balance, _tipOf(_weth));
        assertGt(builder.balance, 0);
    }

    function _expectedProfit(uint256 shares_) internal view returns (uint256) {
        uint256 _pegged = IVaultAdmin(address(stakingVault)).previewRedeem(shares_);
        return IGatewayAdmin(gateway).previewRedeem(address(underlying), _pegged) - amount;
    }

    /// @dev `bps_` of `amount`, rounded up as the contract does
    function _bps(uint256 bps_) internal view returns (uint256) {
        return Math.mulDiv(amount, bps_, 10_000, Math.Rounding.Ceil);
    }

    function _updateMinProfitBps(uint256 bps_) internal {
        vm.prank(owner);
        arbitrage.updateMinProfitBps(bps_);
    }
}

abstract contract ArbitrageForkTest is ArbitrageTestBase {
    /*//////////////////////////////////////////////////////////////
                             BUY AND REDEEM
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_sendsProfitToBeneficiary() public {
        // given
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        uint256 _expected = _expectedProfit(profitableShares);

        // when
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.ArbitrageExecuted(
            Arbitrage.Direction.BuyAndRedeem,
            address(stakingVault),
            address(underlying),
            amount,
            _expected,
            _wethFor(_expected),
            _tipOf(_wethFor(_expected))
        );
        uint256 _profit = _execute(_params, 0);

        // then
        assertGt(_profit, 0);
        assertEq(_profit, _expected);
        _assertPayout(beneficiary, _expected);
    }

    function test_buyAndRedeem_sendsUnswappedProfitToBeneficiary() public {
        // given: the profit swap takes only half of the profit
        uint256 _expected = _expectedProfit(profitableShares);
        uint256 _swapped = _expected / 2;

        // when
        _execute(_buy(profitableShares), 0, _profitSwap(_swapped));

        // then
        assertEq(underlying.balanceOf(beneficiary), _expected - _swapped);
        assertEq(WETH.balanceOf(beneficiary), _wethFor(_swapped) - _tipOf(_wethFor(_swapped)));
        assertEq(builder.balance, _tipOf(_wethFor(_swapped)));
        assertEq(underlying.balanceOf(address(arbitrage)), 0);
    }

    function test_buyAndRedeem_tipsNothingIfTipBpsIsZero() public {
        // given
        vm.prank(owner);
        arbitrage.updateTipBps(0);

        // when
        uint256 _profit = _execute(_buy(profitableShares), 0);

        // then
        assertEq(builder.balance, 0);
        assertEq(WETH.balanceOf(beneficiary), _wethFor(_profit));
    }

    function test_buyAndRedeem_tipsAllIfTipBpsIsMax() public {
        // given
        vm.prank(owner);
        arbitrage.updateTipBps(10_000);

        // when
        uint256 _profit = _execute(_buy(profitableShares), 0);

        // then
        assertEq(builder.balance, _wethFor(_profit));
        assertEq(WETH.balanceOf(beneficiary), 0);
    }

    function test_buyAndRedeem_revertsIfProfitSwapOutputIsBelowMinAmountOut() public {
        // given
        uint256 _weth = _wethFor(_expectedProfit(profitableShares));
        Arbitrage.SwapParams memory _profitParams = _profitSwap();
        _profitParams.minAmountOut = _weth + 1;
        Arbitrage.SwapParams memory _params = _buy(profitableShares);

        // then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientOutput.selector, _weth, _weth + 1));
        _execute(_params, 0, _profitParams);
    }

    function test_buyAndRedeem_leavesNoTokensOrApprovals() public {
        // when: the router pulls less than the approved amount
        _execute(_buy(amount - 1, profitableShares), 0);

        // then
        assertEq(underlying.balanceOf(address(arbitrage)), 0);
        assertEq(stakingVault.balanceOf(address(arbitrage)), 0);
        assertEq(_peggedToken().balanceOf(address(arbitrage)), 0);
        assertEq(WETH.balanceOf(address(arbitrage)), 0);
        assertEq(address(arbitrage).balance, 0);
        assertEq(underlying.allowance(address(arbitrage), address(router)), 0);
        assertEq(underlying.allowance(address(arbitrage), address(profitRouter)), 0);
        assertEq(underlying.allowance(address(arbitrage), address(MORPHO)), 0);
    }

    function test_buyAndRedeem_doesNotSendExistingBalanceToBeneficiary() public {
        // given
        deal(address(underlying), address(arbitrage), 123);

        // when
        uint256 _profit = _execute(_buy(profitableShares), 0);

        // then
        _assertPayout(beneficiary, _profit);
        assertEq(underlying.balanceOf(address(arbitrage)), 123);
    }

    function test_buyAndRedeem_supportsDifferentApproveTarget() public {
        // given
        StubSpender _spender = new StubSpender();
        SplitRouter _splitRouter = new SplitRouter();
        deal(address(stakingVault), address(_splitRouter), profitableShares);
        bytes memory _data =
            abi.encodeCall(SplitRouter.swap, (_spender, underlying, amount, stakingVault, profitableShares));

        // when
        uint256 _profit = _execute(_swapParams(address(_splitRouter), address(_spender), _data), 0);

        // then
        assertGt(_profit, 0);
        assertEq(underlying.allowance(address(arbitrage), address(_spender)), 0);
    }

    function test_buyAndRedeem_usesCurrentBeneficiary() public {
        // given
        vm.prank(owner);
        arbitrage.updateBeneficiary(stranger);

        // when
        uint256 _profit = _execute(_buy(profitableShares), 0);

        // then
        _assertPayout(stranger, _profit);
        assertEq(WETH.balanceOf(beneficiary), 0);
    }

    function testFuzz_buyAndRedeem_neverLowersBalance(uint256 amountIn_, uint256 shares_, uint256 balance_) public {
        // given: an existing balance that a losing trade could consume
        amountIn_ = bound(amountIn_, 0, amount);
        shares_ = bound(shares_, 0, profitableShares);
        balance_ = bound(balance_, 0, amount);
        _updateMinProfitBps(1);
        deal(address(underlying), address(arbitrage), balance_);
        Arbitrage.SwapParams memory _params = _buy(amountIn_, shares_);

        // when
        vm.prank(keeper);
        try arbitrage.buyAndRedeem(stakingVault, underlying, amount, _params, 0, _profitSwap()) {} catch {}

        // then
        assertEq(underlying.balanceOf(address(arbitrage)), balance_);
    }

    /*//////////////////////////////////////////////////////////////
                              PROFIT FLOORS
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_acceptsProfitAtMinProfit() public {
        // given
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        uint256 _expected = _expectedProfit(profitableShares);

        // when
        uint256 _profit = _execute(_params, _expected);

        // then
        assertEq(_profit, _expected);
    }

    function test_buyAndRedeem_revertsIfProfitIsBelowMinProfit() public {
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        uint256 _expected = _expectedProfit(profitableShares);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _expected, _expected + 1));
        _execute(_params, _expected + 1);
    }

    function test_buyAndRedeem_revertsIfProfitIsBelowMinProfitBps() public {
        _updateMinProfitBps(5_000);
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        uint256 _expected = _expectedProfit(profitableShares);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _expected, amount / 2));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfLossWouldUseExistingBalance() public {
        // given
        _updateMinProfitBps(1);
        deal(address(underlying), address(arbitrage), amount);
        Arbitrage.SwapParams memory _params = _buy(profitableShares / 2);
        uint256 _pegged = IVaultAdmin(address(stakingVault)).previewRedeem(profitableShares / 2);
        uint256 _redeemed = IGatewayAdmin(gateway).previewRedeem(address(underlying), _pegged);

        // then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, _redeemed, amount + _bps(1)));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfSharesAreBelowMinAmountOut() public {
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        _params.minAmountOut = profitableShares + 1;

        vm.expectRevert(
            abi.encodeWithSelector(Arbitrage.InsufficientOutput.selector, profitableShares, profitableShares + 1)
        );
        _execute(_params, 0);
    }

    /*//////////////////////////////////////////////////////////////
                              ACCESS CONTROL
    //////////////////////////////////////////////////////////////*/

    function test_buyAndRedeem_revertsIfNotWhitelistedOnVault() public {
        vm.prank(_vaultOwner());
        IVaultAdmin(address(stakingVault)).updateInstantWithdrawWhitelist(address(arbitrage), false);
        Arbitrage.SwapParams memory _params = _buy(profitableShares);

        vm.expectRevert(abi.encodeWithSignature("CooldownEnabled()"));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfNotWhitelistedOnGateway() public {
        vm.prank(_gatewayOwner());
        IGatewayAdmin(gateway).removeFromInstantRedeemWhitelist(address(arbitrage));
        Arbitrage.SwapParams memory _params = _buy(profitableShares);

        vm.expectRevert(abi.encodeWithSignature("CallerNotWhitelisted(address)", address(arbitrage)));
        _execute(_params, 0);
    }

    function test_buyAndRedeem_revertsIfCallerIsNotKeeper() public {
        Arbitrage.SwapParams memory _params = _buy(profitableShares);

        vm.prank(owner);
        vm.expectRevert(Arbitrage.CallerIsNotKeeper.selector);
        arbitrage.buyAndRedeem(stakingVault, underlying, amount, _params, 0, _profitSwap());
    }

    function test_onMorphoFlashLoan_revertsIfCallerIsNotMorpho() public {
        vm.prank(keeper);
        vm.expectRevert(Arbitrage.CallerIsNotMorpho.selector);
        arbitrage.onMorphoFlashLoan(amount, "");
    }

    function test_buyAndRedeem_revertsIfStakingVaultIsNotListed() public {
        // given: a fake vault, whose asset() and gateway() a stolen keeper key would control
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        IStakingVault _fake = IStakingVault(makeAddr("fakeVault"));

        // when / then
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultNotSupported.selector, address(_fake)));
        arbitrage.buyAndRedeem(_fake, underlying, amount, _params, 0, _profitSwap());
    }

    function test_buyAndRedeem_revertsIfStakingVaultWasRemoved() public {
        // given
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        vm.prank(owner);
        arbitrage.removeStakingVault(stakingVault);

        // when / then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultNotSupported.selector, address(stakingVault)));
        _execute(_params, 0);
    }

    /*//////////////////////////////////////////////////////////////
                               SWAP SAFETY
    //////////////////////////////////////////////////////////////*/

    function _protectedTargets() private view returns (address[10] memory) {
        IPeggedToken _otherPegged = IPeggedToken(otherVault.asset());
        return [
            address(stakingVault),
            address(_peggedToken()),
            address(underlying),
            gateway,
            address(MORPHO),
            address(arbitrage),
            address(WETH),
            address(otherVault),
            address(_otherPegged),
            _otherPegged.gateway()
        ];
    }

    function test_buyAndRedeem_revertsIfTargetIsProtected() public {
        address[10] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_swapParams(_targets[i], address(router), ""), 0);
        }
    }

    function test_buyAndRedeem_revertsIfApproveTargetIsProtected() public {
        address[10] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_swapParams(address(router), _targets[i], ""), 0);
        }
    }

    function test_buyAndRedeem_revertsIfProfitSwapTargetIsProtected() public {
        address[10] memory _targets = _protectedTargets();
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_params, 0, _swapParams(_targets[i], address(profitRouter), ""));
        }
    }

    function test_buyAndRedeem_revertsIfProfitSwapApproveTargetIsProtected() public {
        address[10] memory _targets = _protectedTargets();
        Arbitrage.SwapParams memory _params = _buy(profitableShares);
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _execute(_params, 0, _swapParams(address(profitRouter), _targets[i], ""));
        }
    }

    function test_receive_revertsIfSenderIsNotWeth() public {
        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool _success, bytes memory _result) = address(arbitrage).call{value: 1}("");

        assertFalse(_success);
        assertEq(_result, abi.encodeWithSelector(Arbitrage.CallerIsNotWeth.selector));
    }

    function test_buyAndRedeem_revertsIfAmountIsZero() public {
        Arbitrage.SwapParams memory _params = _buy(profitableShares);

        vm.prank(keeper);
        vm.expectRevert(Arbitrage.AmountIsZero.selector);
        arbitrage.buyAndRedeem(stakingVault, underlying, 0, _params, 0, _profitSwap());
    }

    function test_buyAndRedeem_revertsIfUnderlyingIsNotSupported() public {
        // given: WETH, which Morpho lends but the Gateway does not support
        IERC20 _weth = IERC20(0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2);
        deal(address(stakingVault), address(router), profitableShares);
        bytes memory _data = abi.encodeCall(StubRouter.swap, (_weth, 1 ether, stakingVault, profitableShares));

        // then
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSignature("UnsupportedToken(address)", address(_weth)));
        arbitrage.buyAndRedeem(
            stakingVault, _weth, 1 ether, _swapParams(address(router), address(router), _data), 0, _profitSwap()
        );
    }

    function test_buyAndRedeem_revertsOnReentrancy() public {
        // given: the router is a keeper, so that the call gets to the reentrancy guard
        ReentrantRouter _reentrant = new ReentrantRouter();
        vm.prank(owner);
        arbitrage.addKeeper(address(_reentrant));
        bytes memory _data = abi.encodeCall(ReentrantRouter.swap, (arbitrage, stakingVault, underlying));

        // then
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        _execute(_swapParams(address(_reentrant), address(_reentrant), _data), 0);
    }

    /*//////////////////////////////////////////////////////////////
                              MINT AND SELL
    //////////////////////////////////////////////////////////////*/

    function _mintedShares() private view returns (uint256) {
        uint256 _pegged = IGatewayAdmin(gateway).previewDeposit(address(underlying), amount);
        return IVaultAdmin(address(stakingVault)).previewDeposit(_pegged);
    }

    /// @dev Sell `shares_` for `amountOut_`
    function _sell(uint256 shares_, uint256 amountOut_) private returns (Arbitrage.SwapParams memory) {
        deal(address(underlying), address(router), amountOut_);
        return _swapParams(
            address(router),
            address(router),
            abi.encodeCall(StubRouter.swap, (stakingVault, shares_, underlying, amountOut_))
        );
    }

    function _mintAndSell(Arbitrage.SwapParams memory sell_, uint256 minProfit_) private returns (uint256) {
        vm.prank(keeper);
        return arbitrage.mintAndSell(stakingVault, underlying, amount, sell_, minProfit_, _profitSwap());
    }

    function test_mintAndSell_sendsProfitToBeneficiary() public {
        // given
        uint256 _expected = amount / 20;
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount + _expected);

        // when
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.ArbitrageExecuted(
            Arbitrage.Direction.MintAndSell,
            address(stakingVault),
            address(underlying),
            amount,
            _expected,
            _wethFor(_expected),
            _tipOf(_wethFor(_expected))
        );
        uint256 _profit = _mintAndSell(_params, _expected);

        // then
        assertEq(_profit, _expected);
        _assertPayout(beneficiary, _expected);
    }

    function test_mintAndSell_leavesNoTokensOrApprovals() public {
        // when
        _mintAndSell(_sell(_mintedShares(), amount * 2), 0);

        // then
        assertEq(underlying.balanceOf(address(arbitrage)), 0);
        assertEq(stakingVault.balanceOf(address(arbitrage)), 0);
        assertEq(_peggedToken().balanceOf(address(arbitrage)), 0);
        assertEq(underlying.allowance(address(arbitrage), gateway), 0);
        assertEq(underlying.allowance(address(arbitrage), address(MORPHO)), 0);
        assertEq(_peggedToken().allowance(address(arbitrage), address(stakingVault)), 0);
        assertEq(WETH.balanceOf(address(arbitrage)), 0);
        assertEq(address(arbitrage).balance, 0);
    }

    function test_mintAndSell_keepsUnsoldSharesForSweep() public {
        // given
        uint256 _unsold = 100;

        // when
        _mintAndSell(_sell(_mintedShares() - _unsold, amount * 2), 0);

        // then
        assertEq(stakingVault.balanceOf(address(arbitrage)), _unsold);
        assertEq(stakingVault.allowance(address(arbitrage), address(router)), 0);
    }

    function test_mintAndSell_doesNotNeedWhitelist() public {
        // given
        vm.prank(_vaultOwner());
        IVaultAdmin(address(stakingVault)).updateInstantWithdrawWhitelist(address(arbitrage), false);
        vm.prank(_gatewayOwner());
        IGatewayAdmin(gateway).removeFromInstantRedeemWhitelist(address(arbitrage));

        // when
        uint256 _profit = _mintAndSell(_sell(_mintedShares(), amount * 2), 0);

        // then
        assertEq(_profit, amount);
    }

    function test_mintAndSell_revertsIfSaleUsesExistingShares() public {
        // given
        uint256 _minted = _mintedShares();
        deal(address(stakingVault), address(arbitrage), _minted);
        Arbitrage.SwapParams memory _params = _sell(_minted + 1, amount * 2);

        // then
        vm.expectRevert(
            abi.encodeWithSignature(
                "ERC20InsufficientAllowance(address,uint256,uint256)", address(router), _minted, _minted + 1
            )
        );
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfProfitIsBelowMinProfit() public {
        uint256 _amountOut = amount + amount / 20;
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), _amountOut);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, amount / 20, amount / 20 + 1));
        _mintAndSell(_params, amount / 20 + 1);
    }

    function test_mintAndSell_revertsIfProfitIsBelowMinProfitBps() public {
        _updateMinProfitBps(1_000);
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount + amount / 20);

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, amount / 20, amount / 10));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfLossWouldUseExistingBalance() public {
        // given
        _updateMinProfitBps(1);
        deal(address(underlying), address(arbitrage), amount);
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount / 2);

        // then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientProfit.selector, amount / 2, amount + _bps(1)));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfOutputIsBelowMinAmountOut() public {
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount * 2);
        _params.minAmountOut = amount * 2 + 1;

        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InsufficientOutput.selector, amount * 2, amount * 2 + 1));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfTargetIsProtected() public {
        address[10] memory _targets = _protectedTargets();
        for (uint256 i; i < _targets.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(Arbitrage.ProtectedSwapTarget.selector, _targets[i]));
            _mintAndSell(_swapParams(_targets[i], address(router), ""), 0);
        }
    }

    function test_mintAndSell_revertsIfStakingVaultIsNotListed() public {
        // given
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount * 2);
        vm.prank(owner);
        arbitrage.removeStakingVault(stakingVault);

        // when / then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultNotSupported.selector, address(stakingVault)));
        _mintAndSell(_params, 0);
    }

    function test_mintAndSell_revertsIfCallerIsNotKeeper() public {
        Arbitrage.SwapParams memory _params = _sell(_mintedShares(), amount * 2);

        vm.prank(owner);
        vm.expectRevert(Arbitrage.CallerIsNotKeeper.selector);
        arbitrage.mintAndSell(stakingVault, underlying, amount, _params, 0, _profitSwap());
    }

    function test_mintAndSell_revertsOnReentrancy() public {
        // given: the router is a keeper, so that the call gets to the reentrancy guard
        ReentrantRouter _reentrant = new ReentrantRouter();
        vm.prank(owner);
        arbitrage.addKeeper(address(_reentrant));
        bytes memory _data = abi.encodeCall(ReentrantRouter.swap, (arbitrage, stakingVault, underlying));

        // then
        vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        _mintAndSell(_swapParams(address(_reentrant), address(_reentrant), _data), 0);
    }

    function testFuzz_mintAndSell_neverLowersBalances(uint256 sold_, uint256 amountOut_, uint256 balance_) public {
        // given
        uint256 _minted = _mintedShares();
        sold_ = bound(sold_, 0, 2 * _minted);
        amountOut_ = bound(amountOut_, 0, 2 * amount);
        balance_ = bound(balance_, 0, amount);
        _updateMinProfitBps(1);
        deal(address(underlying), address(arbitrage), balance_);
        deal(address(stakingVault), address(arbitrage), _minted);
        Arbitrage.SwapParams memory _params = _sell(sold_, amountOut_);

        // when
        vm.prank(keeper);
        try arbitrage.mintAndSell(stakingVault, underlying, amount, _params, 0, _profitSwap()) {} catch {}

        // then
        assertEq(underlying.balanceOf(address(arbitrage)), balance_);
        assertGe(stakingVault.balanceOf(address(arbitrage)), _minted);
    }

    /*//////////////////////////////////////////////////////////////
                                  ADMIN
    //////////////////////////////////////////////////////////////*/

    function test_constructor_revertsIfStakingVaultIsZero() public {
        // given
        IStakingVault[] memory _list = _vaults();
        _list[1] = IStakingVault(address(0));

        // when / then
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(_list, MORPHO, WETH, beneficiary, keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_constructor_revertsIfMorphoIsZero() public {
        // when / then
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(_vaults(), IMorpho(address(0)), WETH, beneficiary, keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_constructor_revertsIfBeneficiaryIsZero() public {
        // when / then
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(_vaults(), MORPHO, WETH, address(0), keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_constructor_revertsIfKeeperIsZero() public {
        // when / then
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(_vaults(), MORPHO, WETH, beneficiary, address(0), owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_constructor_revertsIfWethIsZero() public {
        // when / then
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        new Arbitrage(_vaults(), MORPHO, IWETH(address(0)), beneficiary, keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_constructor_revertsIfTipBpsIsAboveMax() public {
        // when / then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 10_001));
        new Arbitrage(_vaults(), MORPHO, WETH, beneficiary, keeper, owner, MIN_PROFIT_BPS, 10_001);
    }

    function test_updateTipBps_updatesTipBps() public {
        // when
        vm.prank(owner);
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.TipBpsUpdated(TIP_BPS, 5_000);
        arbitrage.updateTipBps(5_000);

        // then
        assertEq(arbitrage.tipBps(), 5_000);
    }

    function test_updateTipBps_revertsIfAboveMax() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 10_001));
        arbitrage.updateTipBps(10_001);
    }

    function test_addKeeper_addsKeeper() public {
        // when
        vm.prank(owner);
        arbitrage.addKeeper(stranger);

        // then
        assertTrue(arbitrage.isKeeper(stranger));
        assertEq(arbitrage.getKeepers().length, 2);
    }

    function test_removeKeeper_removesKeeper() public {
        // when
        vm.prank(owner);
        arbitrage.removeKeeper(keeper);

        // then
        assertFalse(arbitrage.isKeeper(keeper));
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

    function test_constructor_listsStakingVaults() public view {
        address[] memory _listed = arbitrage.getStakingVaults();
        assertEq(_listed.length, 2);
        assertEq(_listed[0], address(stakingVault));
        assertEq(_listed[1], address(otherVault));
        assertTrue(arbitrage.isStakingVault(address(stakingVault)));
        assertTrue(arbitrage.isStakingVault(address(otherVault)));
    }

    function test_constructor_revertsIfStakingVaultIsDuplicated() public {
        // given
        IStakingVault[] memory _list = _vaults();
        _list[1] = stakingVault;

        // when / then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultAlreadyAdded.selector, address(stakingVault)));
        new Arbitrage(_list, MORPHO, WETH, beneficiary, keeper, owner, MIN_PROFIT_BPS, TIP_BPS);
    }

    function test_addStakingVault_addsStakingVault() public {
        // given
        address _vault = makeAddr("newVault");

        // when
        vm.prank(owner);
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.StakingVaultAdded(_vault);
        arbitrage.addStakingVault(IStakingVault(_vault));

        // then
        assertTrue(arbitrage.isStakingVault(_vault));
        assertEq(arbitrage.getStakingVaults().length, 3);
    }

    function test_addStakingVault_revertsIfAlreadyAdded() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultAlreadyAdded.selector, address(stakingVault)));
        arbitrage.addStakingVault(stakingVault);
    }

    function test_addStakingVault_revertsIfZero() public {
        vm.prank(owner);
        vm.expectRevert(Arbitrage.AddressIsZero.selector);
        arbitrage.addStakingVault(IStakingVault(address(0)));
    }

    function test_removeStakingVault_removesStakingVault() public {
        // when
        vm.prank(owner);
        vm.expectEmit(address(arbitrage));
        emit Arbitrage.StakingVaultRemoved(address(stakingVault));
        arbitrage.removeStakingVault(stakingVault);

        // then
        assertFalse(arbitrage.isStakingVault(address(stakingVault)));
        assertEq(arbitrage.getStakingVaults().length, 1);
    }

    function test_removeStakingVault_revertsIfNotFound() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.StakingVaultNotFound.selector, stranger));
        arbitrage.removeStakingVault(IStakingVault(stranger));
    }

    function test_constructor_revertsIfMinProfitBpsIsZero() public {
        // when / then
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 0));
        new Arbitrage(_vaults(), MORPHO, WETH, beneficiary, keeper, owner, 0, TIP_BPS);
    }

    function test_updateMinProfitBps_revertsIfZero() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 0));
        arbitrage.updateMinProfitBps(0);
    }

    function test_updateMinProfitBps_revertsIfAboveMax() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Arbitrage.InvalidBps.selector, 10_001));
        arbitrage.updateMinProfitBps(10_001);
    }

    function test_sweep_sendsTokens() public {
        deal(address(underlying), address(arbitrage), 100);

        vm.prank(owner);
        arbitrage.sweep(underlying, stranger, 40);

        assertEq(underlying.balanceOf(stranger), 40);
        assertEq(underlying.balanceOf(address(arbitrage)), 60);
    }

    function test_adminFunctions_revertIfCallerIsNotOwner() public {
        bytes[8] memory _calls = [
            abi.encodeCall(Arbitrage.addKeeper, (stranger)),
            abi.encodeCall(Arbitrage.addStakingVault, (IStakingVault(stranger))),
            abi.encodeCall(Arbitrage.removeStakingVault, (stakingVault)),
            abi.encodeCall(Arbitrage.removeKeeper, (keeper)),
            abi.encodeCall(Arbitrage.updateBeneficiary, (stranger)),
            abi.encodeCall(Arbitrage.updateMinProfitBps, (1)),
            abi.encodeCall(Arbitrage.updateTipBps, (1)),
            abi.encodeCall(Arbitrage.sweep, (underlying, stranger, 0))
        ];
        for (uint256 i; i < _calls.length; ++i) {
            vm.prank(keeper);
            (bool _success, bytes memory _result) = address(arbitrage).call(_calls[i]);

            assertFalse(_success);
            assertEq(_result, abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        }
    }
}

contract SVusdUsdcArbitrageForkTest is ArbitrageForkTest {
    function _configure() internal override {
        stakingVault = IStakingVault(0x476310E34D2810f7d79C43A74E4D79405bd7a925);
        otherVault = IStakingVault(0x0cB9D84d4bcEc8d3D5B2d99a6F07f4605325987e);
        underlying = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
        amount = 1_000e6;
        profitableShares = 1_000e18;
    }
}

contract SVetBtcWbtcArbitrageForkTest is ArbitrageForkTest {
    function _configure() internal override {
        stakingVault = IStakingVault(0x0cB9D84d4bcEc8d3D5B2d99a6F07f4605325987e);
        otherVault = IStakingVault(0x476310E34D2810f7d79C43A74E4D79405bd7a925);
        underlying = IERC20(0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599);
        amount = 0.01e8;
        profitableShares = 0.011e18;
    }
}
