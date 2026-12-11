// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @notice A contract that counts distinct wallets that did real work or put capital in (staked, claimed).
interface IWalletCounter {
    function distinctWallets() external view returns (uint256);
}

/// @title Liquidity by performance
/// @notice Holds the DRIVE set aside at genesis for the DAO's own Uniswap position (2.5% of supply: T0 + T1 from the
///         treasury's share, T2 + T3 from infrastructure) and releases it one tranche at a time, only:
///           - on a DAO decision (the controller, the timelock, calls `release`);
///           - in order (T0, T1, T2, T3);
///           - for T1+, once the on-chain wallet count reaches that tranche's threshold;
///           - at least `spacing` after the previous tranche.
///         Released DRIVE goes to `sink` (the timelock, which pairs it and holds the position NFT). Nothing else can
///         move these tokens; a tranche that never qualifies stays here.
/// @dev Immutable. The wallet count is the sum of `distinctWallets()` over the counters fixed at deploy (StakingVault,
///      MiningVault): wallets that staked or were paid for verified work, not sign-ups.
contract LiquidityManager {
    using SafeERC20 for IERC20;

    uint256 public constant TRANCHES = 4;

    IERC20 public immutable drive;
    address public immutable controller;
    address public immutable sink;
    uint256 public immutable spacing;

    uint256[TRANCHES] private _amounts;
    /// @notice Wallet threshold for tranche i (i = 0 has none).
    uint256[TRANCHES] private _thresholds;
    IWalletCounter[] private _counters;

    uint256 public next;
    uint64 public lastReleaseAt;

    event Released(uint256 indexed tranche, uint256 amount, uint256 wallets);

    error NotController();
    error ZeroAddress();
    error BadParams();
    error AllReleased();
    error TooSoon(uint64 openAt);
    error BelowThreshold(uint256 wallets, uint256 threshold);
    error Underfunded(uint256 balance, uint256 needed);

    constructor(
        IERC20 drive_,
        address controller_,
        address sink_,
        uint256 spacing_,
        uint256[TRANCHES] memory amounts_,
        uint256[TRANCHES] memory thresholds_,
        IWalletCounter[] memory counters_
    ) {
        if (address(drive_) == address(0) || controller_ == address(0) || sink_ == address(0)) revert ZeroAddress();
        if (thresholds_[0] != 0 || counters_.length == 0 || counters_.length > 4) revert BadParams();
        for (uint256 i = 0; i < TRANCHES; i++) {
            if (amounts_[i] == 0) revert BadParams();
            if (i > 1 && thresholds_[i] <= thresholds_[i - 1]) revert BadParams();
        }
        if (thresholds_[1] == 0) revert BadParams();
        // Itself as token: release reads balanceOf from a contract with no ERC20 surface. Itself as a
        // counter: wallets() calls distinctWallets() on a contract that does not implement it, so
        // status/release revert for ever. Both are immutable, so refuse them at deploy.
        if (address(drive_) == address(this)) revert ZeroAddress();
        for (uint256 i = 0; i < counters_.length; i++) {
            if (address(counters_[i]) == address(0) || address(counters_[i]) == address(this)) revert ZeroAddress();
        }
        drive = drive_;
        controller = controller_;
        sink = sink_;
        spacing = spacing_;
        _amounts = amounts_;
        _thresholds = thresholds_;
        _counters = counters_;
    }

    function amounts() external view returns (uint256[TRANCHES] memory) { return _amounts; }
    function thresholds() external view returns (uint256[TRANCHES] memory) { return _thresholds; }
    function counters() external view returns (IWalletCounter[] memory) { return _counters; }

    /// @notice Sum of the counters: distinct wallets that staked or were paid for work (a wallet may count in more
    ///         than one counter; the thresholds are set with that in mind).
    function wallets() public view returns (uint256 n) {
        for (uint256 i = 0; i < _counters.length; i++) n += _counters[i].distinctWallets();
    }

    /// @notice Why the next tranche can or cannot be released now: (ok, wallets, threshold, opensAt).
    function status() external view returns (bool ok, uint256 walletCount, uint256 threshold, uint64 opensAt) {
        if (next >= TRANCHES) return (false, wallets(), 0, 0);
        walletCount = wallets();
        threshold = _thresholds[next];
        opensAt = next == 0 ? 0 : uint64(lastReleaseAt + spacing);
        ok = walletCount >= threshold && block.timestamp >= opensAt && drive.balanceOf(address(this)) >= _amounts[next];
    }

    function release() external {
        if (msg.sender != controller) revert NotController();
        uint256 i = next;
        if (i >= TRANCHES) revert AllReleased();
        uint256 count = wallets();
        if (i > 0) {
            uint64 opensAt = uint64(lastReleaseAt + spacing);
            if (block.timestamp < opensAt) revert TooSoon(opensAt);
            if (count < _thresholds[i]) revert BelowThreshold(count, _thresholds[i]);
        }
        uint256 amount = _amounts[i];
        uint256 bal = drive.balanceOf(address(this));
        if (bal < amount) revert Underfunded(bal, amount);
        next = i + 1;
        lastReleaseAt = uint64(block.timestamp);
        drive.safeTransfer(sink, amount);
        emit Released(i, amount, count);
    }
}
