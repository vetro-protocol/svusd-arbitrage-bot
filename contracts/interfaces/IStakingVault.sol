// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IStakingVault is IERC20 {
    /// @notice The pegged token that the vault holds.
    function asset() external view returns (address);

    function deposit(uint256 assets_, address receiver_) external returns (uint256 shares);

    /// @notice Instant redeem. Reverts if the cooldown is on and `owner_` is not whitelisted.
    function redeem(uint256 shares_, address receiver_, address owner_) external returns (uint256 assets);
}
