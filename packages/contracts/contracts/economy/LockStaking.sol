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

/// @title Staked DRIVE with lock terms (stDRIVE, suite v6)
/// @notice Staking by term:
///           - terms of 30 / 60 / 90 / 369 days give 1.0 / 1.25 / 1.5 / 2.5x weight in the fee share. Each stake is
///             its own position, held by the wallet that made it, never transferred; a term can only be lengthened.
///             When a term ends the position rolls into 30 days at 1.0x (`poke`, callable by anyone).
///           - rewards are the protocol's real income (the stakers' share of the 3.69% fee, in USDC and DRIVE) and
///             the early-exit penalties, each streamed over 7 days, so staking just before a payment earns nothing.
///             What a position earns in its current term is paid when the term ends; leaving early forfeits it.
///           - leaving before the term ends costs 3.69% x the share of the term left, rounded up; the fee and the
///             forfeited rewards go back into the stakers' stream. A position that rolled on by itself chose no new
///             term, so it leaves without the fee (it still forfeits the unfinished 30 days' rewards). Every exit
///             then waits `unstakeDelay`, slashable.
///           - voice: stDRIVE = the staked principal (no multiplier: a long term earns more, it does not vote more),
///             ERC20Votes on a timestamp clock, for the Governor (past-block votes) and KernelBoard (canVoiceAt).
///           - bond: `nodeBond` / `evaluatorBond` staked, as StakingVault; a proved fault slashes 3.69% of the stake
///             (at most 10% in 365 days), taken across the account's positions in proportion, to the treasury.
/// @dev The same interfaces as StakingVault (IStakingBond, IStakingRewards, IVotes), so MiningVaultV4, FeeVault and
///      DriveGovernor take it unchanged. Hardening built in: rewards are shared only over at least one whole
///      stDRIVE of weight, products use mulDiv, votes are checkpoints, rewards stream (notify front-run).
contract LockStaking is ERC20, ERC20Permit, ERC20Votes, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant TIERS = 4;
    uint256 public constant EXIT_FEE_BPS = 369;
    uint256 public constant STREAM = 7 days;
    uint256 public constant ROLL_DAYS = 30;
    uint256 public constant MAX_POSITIONS = 16;
    uint256 public constant SLASH_BPS = 369;
    uint256 public constant SLASH_YEAR_CAP_BPS = 1_000;
    uint256 public constant YEAR = 365 days;
    uint256 public constant MAX_REWARD_TOKENS = 4;
    /// @dev Rewards are shared only over at least one whole stDRIVE of weight; below it the stream pauses.
    uint256 public constant MIN_SHARED_WEIGHT = 1e18;
    uint256 private constant ACC = 1e36;
    uint256 private constant BPS = 10_000;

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
    address public setup;

    struct Position {
        address owner;
        uint8 tier;
        uint64 start;
        uint64 end;
        uint128 amount;
        uint128 weight;
        bool rolled; // the current term began by itself at the end of a chosen one: leaving is free of the fee
    }
    mapping(uint256 => Position) public positions;
    mapping(address => uint256[]) private _positionsOf;
    uint256 public nextPosition = 1;
    uint256 public totalWeight;

    struct Stream {
        uint256 rate; // reward units per second, scaled by ACC
        uint64 finish;
        uint64 updated;
        uint256 acc; // per unit of weight, scaled by ACC
    }
    IERC20[] private _rewardTokens;
    mapping(IERC20 => bool) public isRewardToken;
    mapping(IERC20 => Stream) public streams;
    /// @dev Per position and token: weight x acc at its last settlement, and what its current term has earned.
    mapping(uint256 => mapping(IERC20 => uint256)) private _debt;
    mapping(uint256 => mapping(IERC20 => uint256)) public accrued;
    /// @notice Rewards of finished terms, claimable.
    mapping(address => mapping(IERC20 => uint256)) public owed;

    struct Unbonding { uint256 amount; uint64 readyAt; }
    mapping(address => Unbonding) public unbonding;
    uint256 public totalUnbonding;

    struct SlashYear { uint64 since; uint256 base; uint256 slashed; }
    mapping(address => SlashYear) public slashYear;

    uint256 public distinctWallets;
    mapping(address => bool) public everStaked;

    event Staked(address indexed account, uint256 indexed id, uint256 amount, uint8 tier, uint64 end);
    event Extended(uint256 indexed id, uint8 tier, uint64 end);
    event Rolled(uint256 indexed id, uint64 end);
    event Exited(uint256 indexed id, uint256 amount, uint256 fee, bool early);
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
    error BadTier();
    error NotOwner();
    error TooManyPositions();
    error Shorter();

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
        bool hasDrive;
        for (uint256 i = 0; i < rewardTokens_.length; i++) {
            IERC20 t = rewardTokens_[i];
            if (address(t) == address(0) || isRewardToken[t]) revert ZeroAddress();
            isRewardToken[t] = true;
            _rewardTokens.push(t);
            if (t == drive_) hasDrive = true;
        }
        // early-exit fees are paid in DRIVE and streamed to stakers, so DRIVE is always a reward token
        if (!hasDrive) {
            if (_rewardTokens.length == MAX_REWARD_TOKENS) revert TooManyRewardTokens();
            isRewardToken[drive_] = true;
            _rewardTokens.push(drive_);
        }
        _setParams(unstakeDelay_, nodeBond_, evaluatorBond_);
        setup = setup_;
    }

    // ── terms ───────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Days of each term and its weight in basis points.
    function tierDays(uint256 tier) public pure returns (uint256) {
        if (tier == 0) return 30;
        if (tier == 1) return 60;
        if (tier == 2) return 90;
        if (tier == 3) return 369;
        revert BadTier();
    }

    function tierBps(uint256 tier) public pure returns (uint256) {
        if (tier == 0) return 10_000;
        if (tier == 1) return 12_500;
        if (tier == 2) return 15_000;
        if (tier == 3) return 25_000;
        revert BadTier();
    }

    // ── staking ─────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Locks `amount` DRIVE for the term of `tier` as a new position; stDRIVE (votes) equal to `amount`.
    function stake(uint256 amount, uint8 tier) external nonReentrant returns (uint256 id) {
        if (amount == 0) revert ZeroAmount();
        uint256 days_ = tierDays(tier);
        if (_positionsOf[msg.sender].length >= MAX_POSITIONS) revert TooManyPositions();
        drive.safeTransferFrom(msg.sender, address(this), amount);
        _updateAll();
        id = nextPosition++;
        uint128 weight = uint128((amount * tierBps(tier)) / BPS);
        uint64 end = uint64(block.timestamp + days_ * 1 days);
        positions[id] = Position({owner: msg.sender, tier: tier, start: uint64(block.timestamp), end: end, amount: uint128(amount), weight: weight, rolled: false});
        _positionsOf[msg.sender].push(id);
        totalWeight += weight;
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            _debt[id][t] = Math.mulDiv(weight, streams[t].acc, ACC);
        }
        if (!everStaked[msg.sender]) { everStaked[msg.sender] = true; distinctWallets += 1; }
        if (delegates(msg.sender) == address(0)) _delegate(msg.sender, msg.sender);
        _mint(msg.sender, amount);
        emit Staked(msg.sender, id, amount, tier, end);
    }

    /// @notice Lengthens a position's term to `tier` (from now, never ending earlier). What the current term earned
    ///         stays in it: lengthening never releases it, so it cannot be used to collect and then leave early.
    function extend(uint256 id, uint8 tier) external nonReentrant {
        Position storage p = positions[id];
        if (p.owner != msg.sender) revert NotOwner();
        uint256 days_ = tierDays(tier);
        _updateAll();
        // a term that already ended pays out first, so lengthening never locks rewards it had earned
        if (block.timestamp >= p.end) _roll(id);
        _settle(id);
        uint64 end = uint64(block.timestamp + days_ * 1 days);
        if (tier < p.tier || end < p.end) revert Shorter();
        _setWeight(id, uint128((uint256(p.amount) * tierBps(tier)) / BPS));
        p.tier = tier;
        p.end = end;
        p.rolled = false;
        emit Extended(id, tier, end);
    }

    /// @notice A position whose term has ended: its term's rewards become claimable and it rolls into 30 days at
    ///         1.0x. Anyone may call it (any keeper may, for example daily); it changes nothing before the end.
    function poke(uint256[] calldata ids) external nonReentrant {
        _updateAll();
        for (uint256 i = 0; i < ids.length; i++) {
            Position storage p = positions[ids[i]];
            if (p.owner != address(0) && block.timestamp >= p.end) _roll(ids[i]);
        }
    }

    /// @notice Leaves a position: after its term, with its rewards; before it, forfeiting the term's rewards and
    ///         paying 3.69% x the share of the term left (both streamed to the other stakers). The DRIVE then waits
    ///         `unstakeDelay`, still slashable, and `withdraw` releases it.
    function exit(uint256 id) external nonReentrant returns (uint256 fee) {
        Position memory p = positions[id];
        if (p.owner != msg.sender) revert NotOwner();
        _updateAll();
        _settle(id);
        bool early = block.timestamp < p.end;
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            uint256 a = accrued[id][t];
            if (a == 0) continue;
            accrued[id][t] = 0;
            if (early) _feed(t, a);
            else owed[msg.sender][t] += a;
        }
        if (early && !p.rolled) {
            uint256 left = uint256(p.end) - block.timestamp;
            uint256 term = uint256(p.end) - uint256(p.start);
            fee = Math.mulDiv(uint256(p.amount) * EXIT_FEE_BPS, left, BPS * term, Math.Rounding.Ceil);
            if (fee > p.amount) fee = p.amount;
            if (fee > 0) _feed(drive, fee);
        }
        totalWeight -= p.weight;
        _removePosition(msg.sender, id);
        delete positions[id];
        _burn(msg.sender, p.amount);
        uint256 out = uint256(p.amount) - fee;
        if (out > 0) {
            Unbonding storage u = unbonding[msg.sender];
            u.amount += out;
            u.readyAt = uint64(block.timestamp + unstakeDelay);
            totalUnbonding += out;
        }
        emit Exited(id, p.amount, fee, early);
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

    /// @notice Pays what finished terms earned. A position whose term ended is rolled first.
    function claimRewards() external nonReentrant {
        _updateAll();
        uint256[] storage ids = _positionsOf[msg.sender];
        for (uint256 i = 0; i < ids.length; i++) if (block.timestamp >= positions[ids[i]].end) _roll(ids[i]);
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            uint256 amount = owed[msg.sender][t];
            if (amount == 0) continue;
            owed[msg.sender][t] = 0;
            t.safeTransfer(msg.sender, amount);
            emit RewardClaimed(msg.sender, address(t), amount);
        }
    }

    // ── rewards ─────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Pulls `amount` of a reward token and streams it, with what is left of the current stream, over 7 days.
    function notifyReward(IERC20 token, uint256 amount) external nonReentrant {
        if (!isRewardToken[token]) revert NotRewardToken();
        if (amount == 0) return;
        token.safeTransferFrom(msg.sender, address(this), amount);
        _updateAll();
        _feed(token, amount);
        emit RewardNotified(address(token), amount);
    }

    function rewardTokens() external view returns (IERC20[] memory) {
        return _rewardTokens;
    }

    function positionsOf(address account) external view returns (uint256[] memory) {
        return _positionsOf[account];
    }

    /// @notice What position `id` has earned in its current term so far (forfeited if it leaves early).
    function pending(uint256 id, IERC20 token) external view returns (uint256) {
        Position memory p = positions[id];
        if (p.owner == address(0)) return 0;
        uint256 acc = _accNow(token);
        return accrued[id][token] + Math.mulDiv(p.weight, acc, ACC) - _debt[id][token];
    }

    /// @notice The fee leaving position `id` now would cost.
    function exitFee(uint256 id) external view returns (uint256) {
        Position memory p = positions[id];
        if (p.owner == address(0) || p.rolled || block.timestamp >= p.end) return 0;
        uint256 fee = Math.mulDiv(uint256(p.amount) * EXIT_FEE_BPS, uint256(p.end) - block.timestamp, BPS * (uint256(p.end) - uint256(p.start)), Math.Rounding.Ceil);
        return fee > p.amount ? p.amount : fee;
    }

    function _accNow(IERC20 t) private view returns (uint256 acc) {
        Stream memory s = streams[t];
        acc = s.acc;
        uint256 till = block.timestamp < s.finish ? block.timestamp : s.finish;
        if (till > s.updated && totalWeight >= MIN_SHARED_WEIGHT) acc += ((till - s.updated) * s.rate) / totalWeight;
    }

    /// @dev Moves a stream to now. Below MIN_SHARED_WEIGHT nothing is shared: the stream's end moves out by the
    ///      paused time, so what was not paid is paid later, never lost and never piled on one wei.
    function _update(IERC20 t) private {
        Stream storage s = streams[t];
        uint256 till = block.timestamp < s.finish ? block.timestamp : s.finish;
        if (till > s.updated) {
            if (totalWeight >= MIN_SHARED_WEIGHT) s.acc += ((till - s.updated) * s.rate) / totalWeight;
            else s.finish += uint64(till - s.updated);
        }
        s.updated = uint64(block.timestamp);
    }

    function _updateAll() private {
        for (uint256 i = 0; i < _rewardTokens.length; i++) _update(_rewardTokens[i]);
    }

    /// @dev Adds `amount` (already held) to a stream: the rest of the current stream and the new amount over 7 days.
    function _feed(IERC20 t, uint256 amount) private {
        Stream storage s = streams[t];
        uint256 left = s.finish > block.timestamp ? (uint256(s.finish) - block.timestamp) * s.rate : 0;
        s.rate = (amount * ACC + left) / STREAM;
        s.finish = uint64(block.timestamp + STREAM);
        s.updated = uint64(block.timestamp);
    }

    function _settle(uint256 id) private {
        Position storage p = positions[id];
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            uint256 now_ = Math.mulDiv(p.weight, streams[t].acc, ACC);
            accrued[id][t] += now_ - _debt[id][t];
            _debt[id][t] = now_;
        }
    }

    function _setWeight(uint256 id, uint128 weight) private {
        Position storage p = positions[id];
        totalWeight = totalWeight - p.weight + weight;
        p.weight = weight;
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            _debt[id][t] = Math.mulDiv(weight, streams[t].acc, ACC);
        }
    }

    /// @dev The term ended: its rewards become the owner's, and the position runs on for 30 days at 1.0x.
    function _roll(uint256 id) private {
        Position storage p = positions[id];
        _settle(id);
        for (uint256 i = 0; i < _rewardTokens.length; i++) {
            IERC20 t = _rewardTokens[i];
            uint256 a = accrued[id][t];
            if (a == 0) continue;
            accrued[id][t] = 0;
            owed[p.owner][t] += a;
        }
        uint256 start = uint256(p.end);
        uint256 rollLen = ROLL_DAYS * 1 days;
        if (block.timestamp >= start + rollLen) start += ((block.timestamp - start) / rollLen) * rollLen;
        p.start = uint64(start);
        p.end = uint64(start + rollLen);
        p.tier = 0;
        p.rolled = true;
        _setWeight(id, p.amount);
        emit Rolled(id, p.end);
    }

    function _removePosition(address owner, uint256 id) private {
        uint256[] storage ids = _positionsOf[owner];
        for (uint256 i = 0; i < ids.length; i++) {
            if (ids[i] == id) { ids[i] = ids[ids.length - 1]; ids.pop(); return; }
        }
    }

    // ── bond, voice, slashing ───────────────────────────────────────────────────────────────────────────────

    function isBonded(address account, bool evaluator) external view returns (bool) {
        return balanceOf(account) >= (evaluator ? evaluatorBond : nodeBond);
    }

    function canVoice(address account) external view returns (bool) {
        return nodeBond > 0 && balanceOf(account) >= nodeBond;
    }

    /// @notice The voice at a past moment, from the checkpoints (KernelBoard asks it when a proposal opened).
    function canVoiceAt(address account, uint256 timepoint) external view returns (bool) {
        return nodeBond > 0 && getPastVotes(account, timepoint) >= nodeBond;
    }

    /// @notice 3.69% of the account's stake (positions in proportion, then unbonding) for one proved fault, at most
    ///         10% of what it had at the first fault of the current 365 days. To the treasury.
    function slash(address account, bytes32 reason) external nonReentrant returns (uint256 taken) {
        if (!isSlasher[msg.sender]) revert NotSlasher();
        uint256 staked = balanceOf(account);
        Unbonding storage u = unbonding[account];
        uint256 total = staked + u.amount;
        SlashYear storage y = slashYear[account];
        // A slash that takes nothing (no stake, or dust under the cap's rounding) must not start the
        // window: a zero base would make every later stake immune until the year ran out.
        bool fresh = y.since == 0 || block.timestamp >= uint256(y.since) + YEAR;
        uint256 room = ((fresh ? total : y.base) * SLASH_YEAR_CAP_BPS) / BPS;
        uint256 already = fresh ? 0 : y.slashed;
        room = room > already ? room - already : 0;
        taken = (total * SLASH_BPS) / BPS;
        if (taken > room) taken = room;
        if (taken == 0) return 0;
        if (fresh) {
            y.since = uint64(block.timestamp);
            y.base = total;
            y.slashed = 0;
        }
        y.slashed += taken;
        uint256 fromStake = taken <= staked ? taken : staked;
        if (fromStake > 0) {
            _updateAll();
            uint256[] storage ids = _positionsOf[account];
            uint256 left = fromStake;
            for (uint256 i = 0; i < ids.length && left > 0; i++) {
                Position storage p = positions[ids[i]];
                uint256 cut = i + 1 == ids.length ? left : Math.mulDiv(fromStake, p.amount, staked);
                if (cut > p.amount) cut = p.amount;
                if (cut > left) cut = left;
                _settle(ids[i]);
                p.amount -= uint128(cut);
                _setWeight(ids[i], uint128((uint256(p.amount) * tierBps(p.tier)) / BPS));
                left -= cut;
            }
            _burn(account, fromStake - left);
            fromStake -= left;
        }
        uint256 fromUnbonding = taken - fromStake;
        if (fromUnbonding > u.amount) fromUnbonding = u.amount;
        if (fromUnbonding > 0) {
            u.amount -= fromUnbonding;
            totalUnbonding -= fromUnbonding;
        }
        taken = fromStake + fromUnbonding;
        drive.safeTransfer(treasury, taken);
        emit Slashed(account, msg.sender, taken, reason);
    }

    // ── controller ──────────────────────────────────────────────────────────────────────────────────────────

    function setParams(uint256 unstakeDelay_, uint256 nodeBond_, uint256 evaluatorBond_) external {
        if (msg.sender != controller) revert NotController();
        _setParams(unstakeDelay_, nodeBond_, evaluatorBond_);
    }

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

    /// @dev Only stake (mint), exit and slash (burn) move stDRIVE.
    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        if (from != address(0) && to != address(0)) revert Untransferable();
        super._update(from, to, value);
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
