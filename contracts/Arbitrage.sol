// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IGateway} from "./interfaces/IGateway.sol";
import {IMorpho, IMorphoFlashLoanCallback} from "./interfaces/IMorpho.sol";
import {IPeggedToken} from "./interfaces/IPeggedToken.sol";
import {IStakingVault} from "./interfaces/IStakingVault.sol";

/// @title Arbitrage
/// @notice Arbitrages sVUSD between its value and its DEX price, in one transaction:
///         - below value: flash loan (USDC) -> swap -> StakingVault.redeem -> Gateway.redeem -> repay
///         - above value: flash loan (USDC) -> Gateway.deposit -> StakingVault.deposit -> swap -> repay
///         The profit goes to the beneficiary.
/// @dev To buy and redeem, the vault and the Gateway must both whitelist this contract for instant redemptions.
///      Between transactions it holds at most the shares that a sale left over.
contract Arbitrage is IMorphoFlashLoanCallback, Ownable2Step, ReentrancyGuardTransient {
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

    IStakingVault public constant SVUSD = IStakingVault(0x476310E34D2810f7d79C43A74E4D79405bd7a925);
    IPeggedToken public constant VUSD = IPeggedToken(0xCa83DDE9c22254f58e771bE5E157773212AcBAc3);
    IERC20 public constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    IMorpho public constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);

    /// @notice Receives the profit.
    address public beneficiary;
    /// @notice Minimum profit of a trade, in bps of the flash loan.
    uint256 public minProfitBps;

    EnumerableSet.AddressSet private _keepers;

    event ArbitrageExecuted(Direction indexed direction, uint256 amount, uint256 profit);
    event BeneficiaryUpdated(address indexed oldBeneficiary, address indexed newBeneficiary);
    event KeeperAdded(address indexed keeper);
    event KeeperRemoved(address indexed keeper);
    event MinProfitBpsUpdated(uint256 oldMinProfitBps, uint256 newMinProfitBps);
    event Swept(address indexed token, address indexed to, uint256 amount);

    error AddressIsZero();
    error AmountIsZero();
    error CallerIsNotKeeper();
    error CallerIsNotMorpho();
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);
    error InsufficientProfit(uint256 balance, uint256 minBalance);
    error InvalidBps(uint256 bps);
    error KeeperAlreadyAdded(address keeper);
    error KeeperNotFound(address keeper);
    error ProtectedSwapTarget(address target);

    modifier onlyKeeper() {
        if (!isKeeper(msg.sender)) revert CallerIsNotKeeper();
        _;
    }

    constructor(address beneficiary_, address keeper_, address owner_, uint256 minProfitBps_) Ownable(owner_) {
        _updateBeneficiary(beneficiary_);
        _updateMinProfitBps(minProfitBps_);
        _addKeeper(keeper_);
    }

    /*//////////////////////////////////////////////////////////////
                                ARBITRAGE
    //////////////////////////////////////////////////////////////*/

    /// @notice Buy sVUSD and redeem it. Profitable when it trades below its value.
    /// @param amount_ Flash loan amount.
    /// @param buy_ Swap from USDC to sVUSD.
    /// @param minProfit_ Minimum profit, in USDC. `minProfitBps` also applies.
    function buyAndRedeem(uint256 amount_, SwapParams calldata buy_, uint256 minProfit_)
        external
        onlyKeeper
        nonReentrant
        returns (uint256 _profit)
    {
        return _execute(Direction.BuyAndRedeem, amount_, buy_, minProfit_);
    }

    /// @notice Mint sVUSD and sell it. Profitable when it trades above its value.
    /// @dev Unsold shares stay here until the owner sweeps them.
    /// @param amount_ Flash loan amount.
    /// @param sell_ Swap from sVUSD to USDC.
    /// @param minProfit_ Minimum profit, in USDC. `minProfitBps` also applies.
    function mintAndSell(uint256 amount_, SwapParams calldata sell_, uint256 minProfit_)
        external
        onlyKeeper
        nonReentrant
        returns (uint256 _profit)
    {
        return _execute(Direction.MintAndSell, amount_, sell_, minProfit_);
    }

    function _execute(Direction direction_, uint256 amount_, SwapParams calldata swap_, uint256 minProfit_)
        private
        returns (uint256 _profit)
    {
        if (amount_ == 0) revert AmountIsZero();
        _checkSwapTarget(swap_.target);
        _checkSwapTarget(swap_.approveTarget);

        uint256 _balanceBefore = USDC.balanceOf(address(this));
        MORPHO.flashLoan(address(USDC), amount_, abi.encode(direction_, swap_));
        uint256 _balanceAfter = USDC.balanceOf(address(this));

        uint256 _minProfit = Math.max(minProfit_, Math.mulDiv(amount_, minProfitBps, MAX_BPS, Math.Rounding.Ceil));
        if (_balanceAfter < _balanceBefore + _minProfit) {
            revert InsufficientProfit(_balanceAfter, _balanceBefore + _minProfit);
        }

        _profit = _balanceAfter - _balanceBefore;
        USDC.safeTransfer(beneficiary, _profit);

        emit ArbitrageExecuted(direction_, amount_, _profit);
    }

    /// @inheritdoc IMorphoFlashLoanCallback
    /// @dev Morpho calls back only the account that asked for the loan, and only `_execute` asks for one.
    function onMorphoFlashLoan(uint256 assets_, bytes calldata data_) external {
        if (msg.sender != address(MORPHO)) revert CallerIsNotMorpho();
        (Direction _direction, SwapParams memory _params) = abi.decode(data_, (Direction, SwapParams));

        if (_direction == Direction.BuyAndRedeem) {
            uint256 _shares = _swap(USDC, assets_, SVUSD, _params);
            _redeem(_shares);
        } else {
            uint256 _shares = _mint(assets_);
            _swap(SVUSD, _shares, USDC, _params);
        }

        USDC.forceApprove(address(MORPHO), assets_);
    }

    // `_mint` and `_redeem` need no minimum output: the profit check in `_execute` covers it

    /// @dev USDC -> VUSD -> sVUSD
    function _mint(uint256 amount_) private returns (uint256 _shares) {
        IGateway _gw = _gateway();

        USDC.forceApprove(address(_gw), amount_);
        uint256 _vusdAmount = _gw.deposit(address(USDC), amount_, 0, address(this));

        IERC20(VUSD).forceApprove(address(SVUSD), _vusdAmount);
        _shares = SVUSD.deposit(_vusdAmount, address(this));
    }

    /// @dev sVUSD -> VUSD -> USDC
    function _redeem(uint256 shares_) private {
        uint256 _vusdAmount = SVUSD.redeem(shares_, address(this), address(this));
        _gateway().redeem(address(USDC), _vusdAmount, 0, address(this));
    }

    function _swap(IERC20 tokenIn_, uint256 amountIn_, IERC20 tokenOut_, SwapParams memory params_)
        private
        returns (uint256 _amountOut)
    {
        uint256 _balanceBefore = tokenOut_.balanceOf(address(this));

        tokenIn_.forceApprove(params_.approveTarget, amountIn_);
        _call(params_.target, params_.swapCalldata);
        tokenIn_.forceApprove(params_.approveTarget, 0);

        _amountOut = tokenOut_.balanceOf(address(this)) - _balanceBefore;
        if (_amountOut < params_.minAmountOut) revert InsufficientOutput(_amountOut, params_.minAmountOut);
    }

    /// @dev Call `target_` and bubble up its revert
    function _call(address target_, bytes memory data_) private {
        (bool _success, bytes memory _result) = target_.call(data_);
        if (!_success) {
            assembly {
                revert(add(_result, 32), mload(_result))
            }
        }
    }

    /// @dev The swap is an arbitrary call from a whitelisted account. If it could reach the vault, one `approve` would
    ///      let anyone use our whitelist to skip the cooldown.
    function _checkSwapTarget(address target_) private view {
        if (
            target_ == address(SVUSD) || target_ == address(VUSD) || target_ == address(USDC)
                || target_ == address(_gateway()) || target_ == address(MORPHO) || target_ == address(this)
        ) revert ProtectedSwapTarget(target_);
    }

    function _gateway() private view returns (IGateway) {
        return IGateway(VUSD.gateway());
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

    function _updateMinProfitBps(uint256 newMinProfitBps_) private {
        if (newMinProfitBps_ > MAX_BPS) revert InvalidBps(newMinProfitBps_);
        emit MinProfitBpsUpdated(minProfitBps, newMinProfitBps_);
        minProfitBps = newMinProfitBps_;
    }
}
