// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Staked DRIVE (stDRIVE)
/// @notice One stake, three jobs:
///           - voice: stDRIVE is the Governor's vote token (ERC20Votes, timestamp clock); it cannot be transferred;
///           - bond: a mining account needs `nodeBond` staked to be paid, an evaluator `evaluatorBond` to sign;
///           - fee share: the FeeVault pays stakers part of the protocol fee, per reward token, pro rata.
///         It pays no new tokens. Unstaking burns stDRIVE at once (voice and bond stop) and releases the DRIVE after
///         `unstakeDelay`. A proved fault slashes 3.69% of the account's stake (staked + unbonding), at most 10% of it
///         in any 365-day window; slashed DRIVE goes to the treasury.
/// @dev No owner. The controller (the DAO timelock) may set the bonds and the unstake delay inside bounds fixed at
///      deploy, and name the slashers (contracts that prove faults). The deployer names the first slashers once
///      (`finishSetup`, in the deploy itself) and keeps nothing. Reward tokens are fixed at deploy (≤ 4).
contract StakingVault is ERC20, ERC20Permit, ERC20Votes, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant SLASH_BPS = 369;
    uint256 public constant SLASH_YEAR_CAP_BPS = 1_000;
    uint256 public constant YEAR = 365 days;
    uint256 public constant MAX_REWARD_TOKENS = 4;
    /// @dev 1e36: rewards in 6-decimal tokens shared over 18-decimal stakes keep their precision.
    uint256 private constant ACC = 1e36;
    /// @dev Rewards are shared only over at least one whole stDRIVE; below it they wait in `carried`. A first stake of
    ///      one wei made `accPerShare` jump by amount*1e36 and every later bond-sized balance overflowed, freezing bonds
    ///      and mining payouts.
    uint256 public constant MIN_SHARED_SUPPLY = 1e18;

    IERC20 public immutable drive;
    address public immutable controller;
    address public immutable treasury;
    uint256 public immutable minDelay;
    uint256 public immutable maxDelay;
    uint256 public immutable minBond;
    uint256 public immutable maxBond;

    uint256 public unstakeDelay;
    uint256 public nodeBond;
    uint256 public evaluatorBond;
    mapping(address => bool) public isSlasher;
    /// @notice The deploying account (named in the constructor, so a CREATE2 factory can deploy), until it names the first slashers once (they are deployed after this vault); then zero.
    address public setup;

    struct Unbonding { uint256 amount; uint64 readyAt; }
    mapping(address => Unbonding) public unbonding;
    uint256 public totalUnbonding;

    struct SlashYear { uint64 since; uint256 base; uint256 slashed; }
    mapping(address => SlashYear) public slashYear;

    IERC20[] private _rewardTokens;
    mapping(IERC20 => bool) public isRewardToken;
    mapping(IERC20 => uint256) public accPerShare;
    /// @notice Rewards that arrived while nothing was staked; added to the next distribution.
    mapping(IERC20 => uint256) public carried;
    mapping(IERC20 => mapping(address => uint256)) public rewardDebt;
    mapping(IERC20 => mapping(address => uint256)) public owed;

    /// @notice Distinct wallets that ever staked (an on-chain growth metric read by LiquidityManager).
    uint256 public distinctWallets;
    mapping(address => bool) public everStaked;

    event Staked(address indexed account, uint256 amount);
    event UnstakeRequested(address indexed account, uint256 amount, uint64 readyAt);
    event Withdrawn(address indexed account, uint256 amount);
    event Slashed(address indexed account, address indexed slasher, uint256 amount, bytes32 reason);
    event RewardNotified(address indexed token, uint256 amount);
    event RewardClaimed(address indexed account, address indexed token, uint256 amount);
    event ParamsSet(uint256 unstakeDelay, uint256 nodeBond, uint256 evaluatorBond);
    event SlasherSet(address indexed slasher, bool allowed);

    error NotController();
    error NotSlasher();
    error OutOfBounds();
    error ZeroAmount();
    error ZeroAddress();
    error NotReady(uint64 readyAt);
    error Untransferable();
    error NotRewardToken();
    error TooManyRewardTokens();

    constructor(
        IERC20 drive_,
        address controller_,
        address treasury_,
        IERC20[] memory rewardTokens_,
        uint256[4] memory bounds, // minDelay, maxDelay, minBond, maxBond
        uint256 unstakeDelay_,
        uint256 nodeBond_,
        uint256 evaluatorBond_,
        address setup_
    ) ERC20("Staked DRIVE", "stDRIVE") ERC20Permit("Staked DRIVE") {
        if (address(drive_) == address(0) || controller_ == address(0) || treasury_ == address(0) || setup_ == address(0)) revert ZeroAddress();
        if (rewardTokens_.length > MAX_REWARD_TOKENS) revert TooManyRewardTokens();
        if (bounds[0] > bounds[1] || bounds[2] > bounds[3]) revert OutOfBounds();
        drive = drive_;
        controller = controller_;
        treasury = treasury_;
        (minDelay, maxDelay, minBond, maxBond) = (bounds[0], bounds[1], bounds[2], bounds[3]);
        for (uint256 i = 0; i < rewardTokens_.length; i++) {
            if (address(rewardTokens_[i]) == address(0) || isRewardToken[rewardTokens_[i]]) revert ZeroAddress();
            isRewardToken[rewardTokens_[i]] = true;
            _rewardTokens.push(rewardTokens_[i]);
        }
        _setParams(unstakeDelay_, nodeBond_, evaluatorBond_);
        setup = setup_;
    }

    // ── staking ─────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Locks `amount` DRIVE and mints the same stDRIVE. The first stake delegates the voice to the staker.
    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        drive.safeTransferFrom(msg.sender, address(this), amount);
        if (!everStaked[msg.sender]) {
            everStaked[msg.sender] = true;
            distinctWallets += 1;
        }
        if (delegates(msg.sender) == address(0)) _delegate(msg.sender, msg.sender);
        _mint(msg.sender, amount);
        emit Staked(msg.sender, amount);
    }

    /// @notice Burns `amount` stDRIVE now (voice and bond end) and queues the DRIVE for `unstakeDelay`. A new
    ///         request adds to the queue and restarts its clock.
    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _burn(msg.sender, amount);
        Unbonding storage u = unbonding[msg.sender];
        u.amount += amount;
        u.readyAt = uint64(block.timestamp + unstakeDelay);
        totalUnbonding += amount;
        emit UnstakeRequested(msg.sender, amount, u.readyAt);
    }

    function withdraw() external nonReentrant {
        Unbonding memory u = unbonding[msg.sender];
        if (u.amount == 0) revert ZeroAmount();
        if (block.timestamp < u.readyAt) revert NotReady(u.readyAt);
        delete unbonding[msg.sender];
        totalUnbonding -= u.amount;
        drive.safeTransfer(msg.sender, u.amount);
        emit Withdrawn(msg.sender, u.amount);
    }

    /// @notice True when `account` has at least the node bond staked (`evaluator`: the evaluator bond).
    function isBonded(address account, bool evaluator) external view returns (bool) {
        return balanceOf(account) >= (evaluator ? evaluatorBond : nodeBond);
    }

    /// @notice KernelBoard voice gate: one wallet with at least the node bond staked has a voice.
    function canVoice(address account) external view returns (bool) {
        return nodeBond > 0 && balanceOf(account) >= nodeBond;
    }

    /// @notice The same gate at a past moment, from the stake checkpoints: KernelBoard asks it at the moment a proposal
    ///         opened, so a bond unstaked and staked again from a new wallet has no voice on proposals already open.
    ///         Votes are self-delegated at stake, so past votes are the past stake.
    function canVoiceAt(address account, uint256 timepoint) external view returns (bool) {
        return nodeBond > 0 && getPastVotes(account, timepoint) >= nodeBond;
    }

    // ── slashing ────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Takes 3.69% of `account`'s stake (staked first, then unbonding) for one proved fault, never more than
    ///         10% of the stake it had at the first fault of the current 365-day window. Only a slasher (a contract that
    ///         verified the fault itself) may call it. Returns the amount taken, which goes to the treasury.
    function slash(address account, bytes32 reason) external nonReentrant returns (uint256 taken) {
        if (!isSlasher[msg.sender]) revert NotSlasher();
        uint256 staked = balanceOf(account);
        Unbonding storage u = unbonding[account];
        uint256 total = staked + u.amount;
        SlashYear storage y = slashYear[account];
        // A slash that takes nothing (no stake, or dust under the cap's rounding) must not start the
        // window: a zero base would make every later stake immune until the year ran out.
        bool fresh = y.since == 0 || block.timestamp >= uint256(y.since) + YEAR;
        uint256 room = ((fresh ? total : y.base) * SLASH_YEAR_CAP_BPS) / 10_000;
        uint256 already = fresh ? 0 : y.slashed;
        room = room > already ? room - already : 0;
        taken = (total * SLASH_BPS) / 10_000;
        if (taken > room) taken = room;
        if (taken == 0) return 0;
        if (fresh) {
            y.since = uint64(block.timestamp);
            y.base = total;
            y.slashed = 0;
        }
        y.slashed += taken;
        uint256 fromStake = taken <= staked ? taken : staked;
        if (fromStake > 0) _burn(account, fromStake);
        uint256 fromUnbonding = taken - fromStake;
        if (fromUnbonding > 0) {
            u.amount -= fromUnbonding;
            totalUnbonding -= fromUnbonding;
        }
        drive.safeTransfer(treasury, taken);
        emit Slashed(account, msg.sender, taken, reason);
    }

    // ── fee rewards ─────────────────────────────────────────────────────────────────────────────────────────

    function rewardTokens() external view returns (IERC20[] memory) {
        return _rewardTokens;
    }

    /// @notice Pulls `amount` of a reward token from the caller and shares it among current stakers.
    function notifyReward(IERC20 token, uint256 amount) external nonReentrant {
        if (!isRewardToken[token]) revert NotRewardToken();
        if (amount == 0) return;
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 supply = totalSupply();
        uint256 pool = amount + carried[token];
        if (supply < MIN_SHARED_SUPPLY) {
            carried[token] = pool;
        } else {
            carried[token] = 0;
            accPerShare[token] += (pool * ACC) / supply;
        }
        emit RewardNotified(address(token), amount);
    }

    function pendingReward(IERC20 token, address account) public view returns (uint256) {
        return owed[token][account] + Math.mulDiv(balanceOf(account), accPerShare[token], ACC) - rewardDebt[token][account];
    }

    function claimRewards() external nonReentrant {
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            _settle(t, msg.sender);
            uint256 amount = owed[t][msg.sender];
            if (amount == 0) continue;
            owed[t][msg.sender] = 0;
            t.safeTransfer(msg.sender, amount);
            emit RewardClaimed(msg.sender, address(t), amount);
        }
    }

    function _settle(IERC20 t, address account) private {
        uint256 acc = Math.mulDiv(balanceOf(account), accPerShare[t], ACC);
        owed[t][account] += acc - rewardDebt[t][account];
        rewardDebt[t][account] = acc;
    }

    // ── controller ──────────────────────────────────────────────────────────────────────────────────────────

    function setParams(uint256 unstakeDelay_, uint256 nodeBond_, uint256 evaluatorBond_) external {
        if (msg.sender != controller) revert NotController();
        _setParams(unstakeDelay_, nodeBond_, evaluatorBond_);
    }

    /// @notice Names the first slashers (the mining vaults, deployed after this vault) and ends the setup for good.
    function finishSetup(address[] calldata slashers) external {
        if (msg.sender != setup || setup == address(0)) revert NotController();
        setup = address(0);
        for (uint256 i = 0; i < slashers.length; i++) {
            if (slashers[i] == address(0)) revert ZeroAddress();
            isSlasher[slashers[i]] = true;
            emit SlasherSet(slashers[i], true);
        }
    }

    function setSlasher(address slasher, bool allowed) external {
        if (msg.sender != controller) revert NotController();
        if (slasher == address(0)) revert ZeroAddress();
        isSlasher[slasher] = allowed;
        emit SlasherSet(slasher, allowed);
    }

    function _setParams(uint256 delay, uint256 node, uint256 evaluator) private {
        if (delay < minDelay || delay > maxDelay) revert OutOfBounds();
        if (node < minBond || node > maxBond || evaluator < node || evaluator > maxBond) revert OutOfBounds();
        (unstakeDelay, nodeBond, evaluatorBond) = (delay, node, evaluator);
        emit ParamsSet(delay, node, evaluator);
    }

    // ── token plumbing ──────────────────────────────────────────────────────────────────────────────────────

    /// @dev Only mint and burn move stDRIVE; each settles the account's fee rewards first so a balance change never
    ///      earns or loses rewards that arrived before it.
    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        if (from != address(0) && to != address(0)) revert Untransferable();
        address account = from == address(0) ? to : from;
        for (uint256 i = 0; i < _rewardTokens.length; i++) _settle(_rewardTokens[i], account);
        super._update(from, to, value);
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            rewardDebt[t][account] = Math.mulDiv(balanceOf(account), accPerShare[t], ACC);
        }
    }

    function approve(address, uint256) public pure override returns (bool) {
        revert Untransferable();
    }

    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }
}
