// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title Governed reserve vault (Development + Infrastructure, DAO Treasury)
/// @notice Holds one genesis allocation. Only the controller (the DAO timelock) can pay out of it, one payment per
///         reference (a milestone id or a budget line), and never more than two ceilings allow:
///           - vesting: nothing before `start + cliff`, then linear from `start` to `start + duration`
///             (duration 0 = everything at the cliff);
///           - spending rate: at most `periodCap` per `period` seconds (0 = no rate limit).
///         There is no withdraw-all, no sweep and no way to change the ceilings.
/// @dev Development + Infrastructure: cliff + linear ceiling, milestone payments voted by the DAO.
///      DAO Treasury: no vesting, a per-period cap ("bounded governance spending").
contract ReserveVault {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    /// @notice The amount this vault is funded with at genesis; the vesting curve is a share of it.
    uint256 public immutable allocation;
    uint64 public immutable start;
    uint64 public immutable cliff;
    uint64 public immutable duration;
    uint64 public immutable period;
    uint256 public immutable periodCap;

    address public controller;
    uint256 public spent;
    uint256 public currentPeriod;
    uint256 public spentInPeriod;
    mapping(bytes32 => bool) public refUsed;

    event ControllerSet(address indexed previous, address indexed next);
    event Paid(bytes32 indexed ref, address indexed to, uint256 amount);

    error NotController();
    error ZeroAddress();
    error BadParams();
    error RefUsed();
    error AboveAvailable(uint256 available);

    constructor(
        IERC20 token_,
        uint256 allocation_,
        uint64 start_,
        uint64 cliff_,
        uint64 duration_,
        uint64 period_,
        uint256 periodCap_,
        address controller_
    ) {
        if (address(token_) == address(0) || controller_ == address(0) || controller_ == address(this)) revert ZeroAddress();
        if (allocation_ == 0 || (duration_ != 0 && cliff_ > duration_)) revert BadParams();
        if ((period_ == 0) != (periodCap_ == 0)) revert BadParams();
        token = token_;
        allocation = allocation_;
        start = start_;
        cliff = cliff_;
        duration = duration_;
        period = period_;
        periodCap = periodCap_;
        controller = controller_;
        emit ControllerSet(address(0), controller_);
    }

    /// @notice Total that may have been paid out by time `t` under the vesting ceiling.
    function vested(uint256 t) public view returns (uint256) {
        if (t < uint256(start) + cliff) return 0;
        if (duration == 0 || t >= uint256(start) + duration) return allocation;
        return (allocation * (t - start)) / duration;
    }

    /// @notice What the controller can pay right now.
    function available() public view returns (uint256) {
        uint256 v = vested(block.timestamp);
        uint256 room = v > spent ? v - spent : 0;
        if (periodCap == 0) return room;
        uint256 used = _periodIndex() == currentPeriod ? spentInPeriod : 0;
        uint256 rate = periodCap - used;
        return room < rate ? room : rate;
    }

    /// @notice Pays `amount` to `to` for reference `ref` (each reference once).
    function pay(address to, uint256 amount, bytes32 ref) external {
        if (msg.sender != controller) revert NotController();
        if (to == address(0) || to == address(this)) revert ZeroAddress();
        if (amount == 0 || ref == bytes32(0)) revert BadParams();
        if (refUsed[ref]) revert RefUsed();
        uint256 avail = available();
        if (amount > avail) revert AboveAvailable(avail);

        refUsed[ref] = true;
        spent += amount;
        if (periodCap != 0) {
            uint256 p = _periodIndex();
            if (p != currentPeriod) {
                currentPeriod = p;
                spentInPeriod = 0;
            }
            spentInPeriod += amount;
        }
        emit Paid(ref, to, amount);
        token.safeTransfer(to, amount);
    }

    /// @notice Hands control to a new timelock (a governance migration); only the controller itself can.
    function setController(address next) external {
        if (msg.sender != controller) revert NotController();
        if (next == address(0) || next == address(this)) revert ZeroAddress();
        emit ControllerSet(controller, next);
        controller = next;
    }

    function _periodIndex() private view returns (uint256) {
        return block.timestamp < start ? 0 : (block.timestamp - start) / period;
    }
}
