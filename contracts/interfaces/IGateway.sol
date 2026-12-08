// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IGateway {
    /// @notice Burn the caller's pegged tokens (no allowance needed) for `tokenOut_`.
    ///         Reverts if the withdrawal delay is on and the caller is not whitelisted.
    function redeem(address tokenOut_, uint256 peggedTokenIn_, uint256 minAmountOut_, address receiver_)
        external
        returns (uint256 amountOut);
}
