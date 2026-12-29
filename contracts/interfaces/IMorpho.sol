// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IMorpho {
    /// @notice Send `assets_` to the caller, call it back, then pull `assets_` from it. No fee.
    function flashLoan(address token_, uint256 assets_, bytes calldata data_) external;
}

interface IMorphoFlashLoanCallback {
    function onMorphoFlashLoan(uint256 assets_, bytes calldata data_) external;
}
