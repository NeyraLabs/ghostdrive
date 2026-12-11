// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IVoiceGate} from "./KernelBoard.sol";

/// @notice What the stake reads from the board to know how long a voice can still count.
interface IKernelBoardTimes {
    function foundingCloses() external view returns (uint40);
    function votingPeriod() external view returns (uint32);
}

/// @title Voice stake: one wallet, one voice, only with DRIVE
/// @notice The kernel board's voice gate. A wallet has a voice while it keeps at least `minStake` DRIVE locked here
///         and has not asked for it back. One wallet is one voice however much it locks: the board counts accounts,
///         not tokens. Locking (not a balance check) is what stops one stake from voting from many wallets: the
///         tokens cannot move to a second wallet until every vote the first one could have joined has closed.
///
///         Leaving: `requestUnlock` ends the voice at once (votes already cast stand) and frees the tokens after the
///         longest window still open: the founding vote's remaining time, the board's voting period, or
///         `minUnlockDelay`, whichever is longest. `cancelUnlock` takes the voice back while the tokens are still here.
/// @dev No admin can touch stakes: governance (the DAO timelock) only sets `minStake` and `minUnlockDelay` within
///      bounds. Deposits are counted by balance delta, so a fee-on-transfer token cannot credit more than arrived.
contract VoiceStake is IVoiceGate, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    IKernelBoardTimes public immutable board;
    address public immutable governance;

    uint256 public minStake;
    uint32 public minUnlockDelay;

    mapping(address => uint256) public staked;
    /// @notice 0 while the voice is active; otherwise when the tokens can be withdrawn.
    mapping(address => uint64) public unlockAt;
    uint256 public totalStaked;

    event Locked(address indexed account, uint256 amount, uint256 total);
    event UnlockRequested(address indexed account, uint64 at);
    event UnlockCancelled(address indexed account);
    event Withdrawn(address indexed account, uint256 amount);
    event ParamsSet(uint256 minStake, uint32 minUnlockDelay);

    error ZeroAddress();
    error ZeroAmount();
    error BadParams();
    error NotGovernance();
    error UnlockPending();
    error NoUnlock();
    error TooEarly(uint64 at);
    error NothingStaked();

    constructor(IERC20 token_, IKernelBoardTimes board_, address governance_, uint256 minStake_, uint32 minUnlockDelay_) {
        if (address(token_) == address(0) || address(board_) == address(0) || governance_ == address(0)) revert ZeroAddress();
        // Itself as the board would trap every stake: `requestUnlock` reads the board's voting
        // period and founding close from itself, where neither function exists, so an unlock could
        // never start. Itself as token or governance likewise can never work (locking would pull
        // from itself; only itself could call `setParams`). All three are immutable.
        if (address(token_) == address(this) || address(board_) == address(this) || governance_ == address(this)) {
            revert ZeroAddress();
        }
        _checkParams(minStake_, minUnlockDelay_);
        token = token_;
        board = board_;
        governance = governance_;
        minStake = minStake_;
        minUnlockDelay = minUnlockDelay_;
        emit ParamsSet(minStake_, minUnlockDelay_);
    }

    /// @notice Locks `amount` more (approve first). Not while an unlock is pending: cancel it first.
    function lock(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (unlockAt[msg.sender] != 0) revert UnlockPending();
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - before;
        staked[msg.sender] += received;
        totalStaked += received;
        emit Locked(msg.sender, received, staked[msg.sender]);
    }

    function requestUnlock() external {
        if (staked[msg.sender] == 0) revert NothingStaked();
        if (unlockAt[msg.sender] != 0) revert UnlockPending();
        uint64 at = uint64(block.timestamp + unlockDelay());
        unlockAt[msg.sender] = at;
        emit UnlockRequested(msg.sender, at);
    }

    function cancelUnlock() external {
        if (unlockAt[msg.sender] == 0) revert NoUnlock();
        unlockAt[msg.sender] = 0;
        emit UnlockCancelled(msg.sender);
    }

    function withdraw() external nonReentrant {
        uint64 at = unlockAt[msg.sender];
        if (at == 0) revert NoUnlock();
        if (block.timestamp < at) revert TooEarly(at);
        uint256 amount = staked[msg.sender];
        staked[msg.sender] = 0;
        unlockAt[msg.sender] = 0;
        totalStaked -= amount;
        token.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function setParams(uint256 minStake_, uint32 minUnlockDelay_) external {
        if (msg.sender != governance) revert NotGovernance();
        _checkParams(minStake_, minUnlockDelay_);
        minStake = minStake_;
        minUnlockDelay = minUnlockDelay_;
        emit ParamsSet(minStake_, minUnlockDelay_);
    }

    /// @notice One wallet, one voice: enough locked and no unlock pending.
    function canVoice(address account) public view returns (bool) {
        return unlockAt[account] == 0 && staked[account] >= minStake && staked[account] != 0;
    }

    /// @notice How long tokens stay locked after an unlock request made now.
    function unlockDelay() public view returns (uint256 d) {
        d = minUnlockDelay;
        uint256 period = board.votingPeriod();
        if (period > d) d = period;
        uint256 closes = board.foundingCloses();
        if (closes > block.timestamp && closes - block.timestamp > d) d = closes - block.timestamp;
    }

    function _checkParams(uint256 minStake_, uint32 minUnlockDelay_) private pure {
        if (minStake_ == 0) revert BadParams();
        if (minUnlockDelay_ > 365 days) revert BadParams();
    }
}
