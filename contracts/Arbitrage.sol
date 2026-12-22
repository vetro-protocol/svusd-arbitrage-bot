// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IGateway} from "./interfaces/IGateway.sol";
import {IMorpho, IMorphoFlashLoanCallback} from "./interfaces/IMorpho.sol";
import {IPeggedToken} from "./interfaces/IPeggedToken.sol";
import {IStakingVault} from "./interfaces/IStakingVault.sol";
import {IWETH} from "./interfaces/IWETH.sol";

/// @title Arbitrage
/// @notice Arbitrages a Vetro staked token between its value and its DEX price, in one transaction:
///         - below value: flash loan (underlying) -> swap -> StakingVault.redeem -> Gateway.redeem -> repay
///         - above value: flash loan (underlying) -> Gateway.deposit -> StakingVault.deposit -> swap -> repay
///         The profit is swapped to WETH. `tipBps` of it is paid in ETH to the block builder (`block.coinbase`), so the
///         keeper needs ETH only for the base fee; the rest goes to the beneficiary.
/// @dev Deploy one instance for each staking vault. To buy and redeem, the vault and the Gateway must both whitelist
///      the instance for instant redemptions. Between transactions it holds at most the shares that a sale left over.
contract Arbitrage is IMorphoFlashLoanCallback, Ownable2Step, ReentrancyGuardTransient {
    using Address for address;
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    enum Direction {
        BuyAndRedeem,
        MintAndSell
    }

    struct SwapParams {
        address target; // contract to call
        address approveTarget; // contract to approve, may differ from target
        bytes swapCalldata;
        uint256 minAmountOut;
    }

    uint256 public constant MAX_BPS = 10_000;

    IStakingVault public immutable stakingVault;
    IPeggedToken public immutable peggedToken;
    IMorpho public immutable morpho;
    IWETH public immutable weth;

    /// @notice Receives the profit.
    address public beneficiary;
    /// @notice Minimum profit of a trade, in bps of the flash loan. Never 0.
    uint256 public minProfitBps;
    /// @notice Share of the profit, after its swap to WETH, paid in ETH to `block.coinbase`, in bps.
    uint256 public tipBps;

    EnumerableSet.AddressSet private _keepers;

    event ArbitrageExecuted(
        Direction indexed direction,
        address indexed underlying,
        uint256 amount,
        uint256 profit,
        uint256 wethOut,
        uint256 tip
    );
    event BeneficiaryUpdated(address indexed oldBeneficiary, address indexed newBeneficiary);
    event KeeperAdded(address indexed keeper);
    event KeeperRemoved(address indexed keeper);
    event MinProfitBpsUpdated(uint256 oldMinProfitBps, uint256 newMinProfitBps);
    event Swept(address indexed token, address indexed to, uint256 amount);
    event TipBpsUpdated(uint256 oldTipBps, uint256 newTipBps);

    error AddressIsZero();
    error AmountIsZero();
    error CallerIsNotKeeper();
    error CallerIsNotMorpho();
    error CallerIsNotWeth();
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error InsufficientProfit(uint256 balance, uint256 minBalance);
    error InvalidBps(uint256 bps);
    error KeeperAlreadyAdded(address keeper);
    error KeeperNotFound(address keeper);
    error ProfitSwapOverspent(uint256 balance, uint256 minBalance);
    error ProtectedSwapTarget(address target);

    modifier onlyKeeper() {
        if (!isKeeper(msg.sender)) revert CallerIsNotKeeper();
        _;
    }

    constructor(
        IStakingVault stakingVault_,
        IMorpho morpho_,
        IWETH weth_,
        address beneficiary_,
        address keeper_,
        address owner_,
        uint256 minProfitBps_,
        uint256 tipBps_
    ) Ownable(owner_) {
        if (address(stakingVault_) == address(0) || address(morpho_) == address(0) || address(weth_) == address(0)) {
            revert AddressIsZero();
        }

        stakingVault = stakingVault_;
        peggedToken = IPeggedToken(stakingVault_.asset());
        morpho = morpho_;
        weth = weth_;

        _updateBeneficiary(beneficiary_);
        _updateMinProfitBps(minProfitBps_);
        _updateTipBps(tipBps_);
        _addKeeper(keeper_);
    }

    /*//////////////////////////////////////////////////////////////
                                ARBITRAGE
    //////////////////////////////////////////////////////////////*/

    /// @notice Buy the staked token and redeem it. Profitable when it trades below its value.
    /// @param underlying_ Token to flash-loan, and to redeem to. The Gateway must support it.
    /// @param amount_ Flash loan amount.
    /// @param buy_ Swap from `underlying_` to staking vault shares.
    /// @param minProfit_ Minimum profit, in `underlying_`. `minProfitBps` also applies.
    /// @param profitSwap_ Swap from `underlying_` to WETH, of at most the profit. Unswapped profit goes to the beneficiary.
    function buyAndRedeem(
        IERC20 underlying_,
        uint256 amount_,
        SwapParams calldata buy_,
        uint256 minProfit_,
        SwapParams calldata profitSwap_
    ) external onlyKeeper nonReentrant returns (uint256 _profit) {
        return _execute(Direction.BuyAndRedeem, underlying_, amount_, buy_, minProfit_, profitSwap_);
    }

    /// @notice Mint the staked token and sell it. Profitable when it trades above its value.
    /// @dev Unsold shares stay here until the owner sweeps them.
    /// @param underlying_ Token to flash-loan, and to mint from. The Gateway must support it.
    /// @param amount_ Flash loan amount.
    /// @param sell_ Swap from staking vault shares to `underlying_`.
    /// @param minProfit_ Minimum profit, in `underlying_`. `minProfitBps` also applies.
    /// @param profitSwap_ Swap from `underlying_` to WETH, of at most the profit. Unswapped profit goes to the beneficiary.
    function mintAndSell(
        IERC20 underlying_,
        uint256 amount_,
        SwapParams calldata sell_,
        uint256 minProfit_,
        SwapParams calldata profitSwap_
    ) external onlyKeeper nonReentrant returns (uint256 _profit) {
        return _execute(Direction.MintAndSell, underlying_, amount_, sell_, minProfit_, profitSwap_);
    }

    function _execute(
        Direction direction_,
        IERC20 underlying_,
        uint256 amount_,
        SwapParams calldata swap_,
        uint256 minProfit_,
        SwapParams calldata profitSwap_
    ) private returns (uint256 _profit) {
        if (amount_ == 0) revert AmountIsZero();
        _checkSwapTarget(swap_.target, underlying_);
        _checkSwapTarget(swap_.approveTarget, underlying_);
        _checkSwapTarget(profitSwap_.target, underlying_);
        _checkSwapTarget(profitSwap_.approveTarget, underlying_);

        uint256 _balanceBefore = underlying_.balanceOf(address(this));
        morpho.flashLoan(address(underlying_), amount_, abi.encode(direction_, underlying_, swap_));
        uint256 _balanceAfter = underlying_.balanceOf(address(this));

        uint256 _minProfit = Math.max(minProfit_, Math.mulDiv(amount_, minProfitBps, MAX_BPS, Math.Rounding.Ceil));
        if (_balanceAfter < _balanceBefore + _minProfit) {
            revert InsufficientProfit(_balanceAfter, _balanceBefore + _minProfit);
        }

        _profit = _balanceAfter - _balanceBefore;
        (uint256 _wethOut, uint256 _tip) = _payout(underlying_, _balanceBefore, _profit, profitSwap_);

        emit ArbitrageExecuted(direction_, address(underlying_), amount_, _profit, _wethOut, _tip);
    }

    /// @dev Profit -> WETH; `tipBps` of it to the builder in ETH, the rest (and any unswapped profit) to the beneficiary
    function _payout(IERC20 underlying_, uint256 balanceBefore_, uint256 profit_, SwapParams calldata profitSwap_)
        private
        returns (uint256 _wethOut, uint256 _tip)
    {
        address _beneficiary = beneficiary;
        _wethOut = _swap(underlying_, profit_, weth, profitSwap_);

        // The approval caps the spend at the profit; check anyway, so the swap can never reach older funds.
        uint256 _balance = underlying_.balanceOf(address(this));
        if (_balance < balanceBefore_) revert ProfitSwapOverspent(_balance, balanceBefore_);
        if (_balance > balanceBefore_) underlying_.safeTransfer(_beneficiary, _balance - balanceBefore_);

        _tip = Math.mulDiv(_wethOut, tipBps, MAX_BPS);
        if (_tip > 0) {
            weth.withdraw(_tip);
            Address.sendValue(payable(block.coinbase), _tip);
        }
        if (_wethOut > _tip) IERC20(weth).safeTransfer(_beneficiary, _wethOut - _tip);
    }

    /// @dev Only `weth.withdraw` sends ETH here.
    receive() external payable {
        if (msg.sender != address(weth)) revert CallerIsNotWeth();
    }

    /// @inheritdoc IMorphoFlashLoanCallback
    /// @dev Morpho calls back only the account that asked for the loan, and only `_execute` asks for one.
    function onMorphoFlashLoan(uint256 assets_, bytes calldata data_) external {
        if (msg.sender != address(morpho)) revert CallerIsNotMorpho();
        (Direction _direction, IERC20 _underlying, SwapParams memory _params) =
            abi.decode(data_, (Direction, IERC20, SwapParams));

        if (_direction == Direction.BuyAndRedeem) {
            uint256 _shares = _swap(_underlying, assets_, stakingVault, _params);
            _redeem(_underlying, _shares);
        } else {
            uint256 _shares = _mint(_underlying, assets_);
            _swap(stakingVault, _shares, _underlying, _params);
        }

        _underlying.forceApprove(address(morpho), assets_);
    }

    // `_mint` and `_redeem` need no minimum output: the profit check in `_execute` covers it

    /// @dev Underlying -> pegged token -> shares
    function _mint(IERC20 underlying_, uint256 amount_) private returns (uint256 _shares) {
        IGateway _gw = _gateway();

        underlying_.forceApprove(address(_gw), amount_);
        uint256 _peggedAmount = _gw.deposit(address(underlying_), amount_, 0, address(this));
        underlying_.forceApprove(address(_gw), 0);

        IERC20(peggedToken).forceApprove(address(stakingVault), _peggedAmount);
        _shares = stakingVault.deposit(_peggedAmount, address(this));
        IERC20(peggedToken).forceApprove(address(stakingVault), 0);
    }

    /// @dev Shares -> pegged token -> underlying
    function _redeem(IERC20 underlying_, uint256 shares_) private {
        uint256 _peggedAmount = stakingVault.redeem(shares_, address(this), address(this));
        _gateway().redeem(address(underlying_), _peggedAmount, 0, address(this));
    }

    function _swap(IERC20 tokenIn_, uint256 amountIn_, IERC20 tokenOut_, SwapParams memory params_)
        private
        returns (uint256 _amountOut)
    {
        uint256 _balanceBefore = tokenOut_.balanceOf(address(this));

        tokenIn_.forceApprove(params_.approveTarget, amountIn_);
        params_.target.functionCall(params_.swapCalldata);
        tokenIn_.forceApprove(params_.approveTarget, 0);

        _amountOut = tokenOut_.balanceOf(address(this)) - _balanceBefore;
        if (_amountOut < params_.minAmountOut) revert InsufficientOutput(_amountOut, params_.minAmountOut);
    }

    /// @dev The swap is an arbitrary call from a whitelisted account. If it could reach the vault, one `approve` would
    ///      let anyone use our whitelist to skip the cooldown.
    function _checkSwapTarget(address target_, IERC20 underlying_) private view {
        if (
            target_ == address(stakingVault) || target_ == address(peggedToken) || target_ == address(underlying_)
                || target_ == address(_gateway()) || target_ == address(morpho) || target_ == address(this)
                || target_ == address(weth)
        ) revert ProtectedSwapTarget(target_);
    }

    function _gateway() private view returns (IGateway) {
        return IGateway(peggedToken.gateway());
    }

    /*//////////////////////////////////////////////////////////////
                                 KEEPERS
    //////////////////////////////////////////////////////////////*/

    function addKeeper(address keeper_) external onlyOwner {
        _addKeeper(keeper_);
    }

    function removeKeeper(address keeper_) external onlyOwner {
        if (!_keepers.remove(keeper_)) revert KeeperNotFound(keeper_);
        emit KeeperRemoved(keeper_);
    }

    function isKeeper(address account_) public view returns (bool) {
        return _keepers.contains(account_);
    }

    function getKeepers() external view returns (address[] memory) {
        return _keepers.values();
    }

    function _addKeeper(address keeper_) private {
        if (keeper_ == address(0)) revert AddressIsZero();
        if (!_keepers.add(keeper_)) revert KeeperAlreadyAdded(keeper_);
        emit KeeperAdded(keeper_);
    }

    /*//////////////////////////////////////////////////////////////
                                  ADMIN
    //////////////////////////////////////////////////////////////*/

    function updateBeneficiary(address newBeneficiary_) external onlyOwner {
        _updateBeneficiary(newBeneficiary_);
    }

    function updateMinProfitBps(uint256 newMinProfitBps_) external onlyOwner {
        _updateMinProfitBps(newMinProfitBps_);
    }

    function updateTipBps(uint256 newTipBps_) external onlyOwner {
        _updateTipBps(newTipBps_);
    }

    /// @notice Rescue tokens that were sent here by mistake.
    function sweep(IERC20 token_, address to_, uint256 amount_) external onlyOwner nonReentrant {
        token_.safeTransfer(to_, amount_);
        emit Swept(address(token_), to_, amount_);
    }

    function _updateBeneficiary(address newBeneficiary_) private {
        if (newBeneficiary_ == address(0)) revert AddressIsZero();
        emit BeneficiaryUpdated(beneficiary, newBeneficiary_);
        beneficiary = newBeneficiary_;
    }

    /// @dev Zero is rejected: a floor of 0 lets a stolen keeper key skip the cooldown for only the Gateway fee, or use
    ///      the swap call to approve a token that is not protected (such as USDT) to itself, which we cannot revoke.
    function _updateMinProfitBps(uint256 newMinProfitBps_) private {
        if (newMinProfitBps_ == 0 || newMinProfitBps_ > MAX_BPS) revert InvalidBps(newMinProfitBps_);
        emit MinProfitBpsUpdated(minProfitBps, newMinProfitBps_);
        minProfitBps = newMinProfitBps_;
    }

    function _updateTipBps(uint256 newTipBps_) private {
        if (newTipBps_ > MAX_BPS) revert InvalidBps(newTipBps_);
        emit TipBpsUpdated(tipBps, newTipBps_);
        tipBps = newTipBps_;
    }
}
