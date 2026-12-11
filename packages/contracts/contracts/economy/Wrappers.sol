// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {VestingWallet} from "@openzeppelin/contracts/finance/VestingWallet.sol";
import {VestingWalletCliff} from "@openzeppelin/contracts/finance/VestingWalletCliff.sol";

/// @title DRIVE timelock
/// @notice Stock OpenZeppelin TimelockController, named so it has its own artifact. Two are deployed:
///         the standard timelock (3 days; proposer = DriveGovernor) and the high-risk timelock
///         (9 days in total; proposer = the standard timelock, extra delay 6 days). Executors: anyone.
contract DriveTimelock is TimelockController {
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors, address admin)
        TimelockController(minDelay, proposers, executors, admin)
    {}
}

/// @title Early-contributor vesting
/// @notice Stock OpenZeppelin VestingWalletCliff: nothing before `start + cliff`, then linear to
///         `start + duration`. One wallet per beneficiary; the beneficiary (owner) may transfer the wallet.
///         Tokens held here cannot vote (VestingWallet does not delegate), as is wanted for locked balances.
contract ContributorVesting is VestingWalletCliff {
    error ZeroDuration();

    constructor(address beneficiary, uint64 start, uint64 duration, uint64 cliff)
        VestingWallet(beneficiary, start, duration)
        VestingWalletCliff(cliff)
    {
        if (duration == 0) revert ZeroDuration();
    }
}
