// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title Test DRIVE faucet (testnets only)
/// @notice Gives `amount` Test DRIVE to the caller once per `interval`, so anyone can try the DAO the way it will work
///         on mainnet (lock DRIVE, get a voice). Funded by the DAO treasury through a governance vote; no owner, no
///         withdraw. It stands in for buying or earning DRIVE and refuses to deploy on Base or Ethereum mainnet.
contract TestDriveFaucet {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    uint256 public immutable amount;
    uint32 public immutable interval;
    mapping(address => uint64) public lastDrip;

    event Dripped(address indexed to, uint256 amount);

    error NotATestnet();
    error ZeroAddress();
    error BadParams();
    error TooSoon(uint64 nextAt);
    error Empty();

    constructor(IERC20 token_, uint256 amount_, uint32 interval_) {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        if (address(token_) == address(0)) revert ZeroAddress();
        if (amount_ == 0 || interval_ == 0) revert BadParams();
        token = token_;
        amount = amount_;
        interval = interval_;
    }

    function drip() external {
        uint64 last = lastDrip[msg.sender];
        if (last != 0 && block.timestamp < uint256(last) + interval) revert TooSoon(uint64(uint256(last) + interval));
        if (token.balanceOf(address(this)) < amount) revert Empty();
        lastDrip[msg.sender] = uint64(block.timestamp);
        token.safeTransfer(msg.sender, amount);
        emit Dripped(msg.sender, amount);
    }

    function nextDripAt(address account) external view returns (uint256) {
        uint64 last = lastDrip[account];
        return last == 0 ? 0 : uint256(last) + interval;
    }
}
