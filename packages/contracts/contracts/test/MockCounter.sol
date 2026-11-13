// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/// @notice Test only: a wallet counter whose value the test sets.
contract MockCounter {
    uint256 public distinctWallets;
    function set(uint256 n) external { distinctWallets = n; }
}
