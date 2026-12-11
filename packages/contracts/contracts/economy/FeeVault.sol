// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice What the FeeVault needs from StakingVault.
interface IStakingRewards {
    function isRewardToken(IERC20 token) external view returns (bool);
    function totalSupply() external view returns (uint256);
    function notifyReward(IERC20 token, uint256 amount) external;
}

/// @title Protocol fee vault
/// @notice Collects the 3.69% fee (FeeRouter, StorageEscrow) and splits what it holds of a token, on anyone's call:
///         a split set at construction and by the controller (`SplitSet`): suite v4 used treasury 50%, stakers 30%, protocol-owned liquidity 20%, suite v6 stakers 50%, treasury 30%, liquidity 20%. The
///         liquidity share stays here, booked per token, and leaves only by a controller (DAO) withdrawal; the rounding
///         remainder goes to the treasury. If nobody stakes, or stakers are not paid in that token, their share goes to
///         the treasury too.
/// @dev The controller (the DAO timelock) may move the split inside bounds fixed in code: each share 10%–70%, sum
///      100%. The recipients are fixed at deploy.
contract FeeVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MIN_SHARE_BPS = 1_000;
    uint256 public constant MAX_SHARE_BPS = 7_000;

    address public immutable controller;
    address public immutable treasury;
    IStakingRewards public immutable staking;

    uint256 public treasuryBps;
    uint256 public stakersBps;
    uint256 public liquidityBps;

    /// @notice The liquidity share held here, per token.
    mapping(IERC20 => uint256) public liquidityHeld;

    event Distributed(address indexed token, uint256 treasuryAmount, uint256 stakersAmount, uint256 liquidityAmount);
    event SplitSet(uint256 treasuryBps, uint256 stakersBps, uint256 liquidityBps);
    event LiquidityWithdrawn(address indexed token, address indexed to, uint256 amount);

    error NotController();
    error BadSplit();
    error ZeroAddress();
    error AboveHeld(uint256 held);

    constructor(address controller_, address treasury_, IStakingRewards staking_, uint256[3] memory split) {
        // itself in any role bricks or traps the split: it can never call setSplit/withdrawLiquidity as its own
        // controller, its treasury share would be redistributed for ever, and it has no isRewardToken/notifyReward
        if (controller_ == address(0) || treasury_ == address(0) || address(staking_) == address(0)) revert ZeroAddress();
        if (controller_ == address(this) || treasury_ == address(this) || address(staking_) == address(this)) revert ZeroAddress();
        controller = controller_;
        treasury = treasury_;
        staking = staking_;
        _setSplit(split);
    }

    /// @notice What `distribute(token)` would split now (everything held beyond the booked liquidity share).
    function distributable(IERC20 token) public view returns (uint256) {
        return token.balanceOf(address(this)) - liquidityHeld[token];
    }

    function distribute(IERC20 token) external nonReentrant {
        uint256 amount = distributable(token);
        if (amount == 0) return;
        uint256 toStakers = (amount * stakersBps) / 10_000;
        uint256 toLiquidity = (amount * liquidityBps) / 10_000;
        if (toStakers > 0 && (!staking.isRewardToken(token) || staking.totalSupply() == 0)) toStakers = 0;
        uint256 toTreasury = amount - toStakers - toLiquidity;
        liquidityHeld[token] += toLiquidity;
        token.safeTransfer(treasury, toTreasury);
        if (toStakers > 0) {
            token.forceApprove(address(staking), toStakers);
            staking.notifyReward(token, toStakers);
        }
        emit Distributed(address(token), toTreasury, toStakers, toLiquidity);
    }

    /// @notice The DAO spends the liquidity share (buys DRIVE in small orders, deepens its own pool).
    function withdrawLiquidity(IERC20 token, address to, uint256 amount) external nonReentrant {
        if (msg.sender != controller) revert NotController();
        if (to == address(0)) revert ZeroAddress();
        uint256 held = liquidityHeld[token];
        if (amount > held) revert AboveHeld(held);
        liquidityHeld[token] = held - amount;
        token.safeTransfer(to, amount);
        emit LiquidityWithdrawn(address(token), to, amount);
    }

    function setSplit(uint256[3] calldata split) external {
        if (msg.sender != controller) revert NotController();
        _setSplit(split);
    }

    function _setSplit(uint256[3] memory s) private {
        for (uint256 i = 0; i < 3; i++) if (s[i] < MIN_SHARE_BPS || s[i] > MAX_SHARE_BPS) revert BadSplit();
        if (s[0] + s[1] + s[2] != 10_000) revert BadSplit();
        (treasuryBps, stakersBps, liquidityBps) = (s[0], s[1], s[2]);
        emit SplitSet(s[0], s[1], s[2]);
    }
}
