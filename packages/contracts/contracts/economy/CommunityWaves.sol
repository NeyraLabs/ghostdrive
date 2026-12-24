// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title Community activity distribution (90-day waves)
/// @notice Holds the community reserve (9.63% of supply) and pays it out in waves of `waveLength` seconds
///         (90 days). After a wave closes, the publisher posts a Merkle root of (wave, account, amount) with the
///         wave's total and its per-user ceiling. After a challenge window, during which the guardian may veto,
///         each account claims once per wave (the pair (wave, account) is a nullifier).
///
///         Caps, all enforced here:
///           - a wave's total is at most WAVE_CAP = 3.69% of the reserve (1,311,230.43 DRIVE);
///           - one account at most the wave's per-user ceiling;
///           - all waves together at most the reserve (lifetime cap): declared totals never exceed it.
///         Unclaimed amounts stay in this vault; nothing can sweep them.
/// @dev Eligibility (activity, uniqueness) is decided off-chain by the publisher; this contract cannot tell one
///      person from many wallets. The admin (the DAO high-risk timelock) names the publisher and the
///      guardian; the guardian can pause and veto, never pay.
contract CommunityWaves {
    using SafeERC20 for IERC20;

    /// @notice 3.69% of the reserve, in basis points.
    uint256 public constant WAVE_CAP_BPS = 369;

    IERC20 public immutable token;
    uint256 public immutable reserve;
    uint256 public immutable waveCap;
    uint64 public immutable start;
    uint64 public immutable waveLength;
    uint64 public immutable challengeWindow;

    address public admin;
    /// @notice The admin named by `transferAdmin`, until it calls `acceptAdmin` (two steps: a typo cannot lose the admin).
    address public pendingAdmin;
    address public publisher;
    address public guardian;
    bool public paused;
    /// @notice Wall-clock start of the current pause (0 while not paused).
    uint64 public pausedAt;
    /// @notice Total wall-clock seconds spent in completed pauses.
    uint256 public totalPaused;

    struct Wave {
        bytes32 root;
        uint128 total;
        uint128 claimed;
        uint128 perUserCap;
        /// @notice Challenge deadline in virtual time (see _challengeNow): paused
        ///         time does not count. Use claimableAtOf for wall time.
        uint64 claimableAt;
    }

    mapping(uint256 => Wave) public waves;
    mapping(uint256 => mapping(address => bool)) public hasClaimed;
    /// @notice Sum of the totals of all published (not vetoed) waves: the lifetime commitment.
    uint256 public totalDeclared;
    uint256 public totalClaimed;

    event AdminTransferred(address indexed previous, address indexed next);
    event AdminTransferStarted(address indexed current, address indexed pending);
    event PublisherSet(address indexed publisher);
    event GuardianSet(address indexed guardian);
    event Paused(bool paused);
    event WavePublished(uint256 indexed wave, bytes32 root, uint256 total, uint256 perUserCap, uint64 claimableAt);
    event WaveVetoed(uint256 indexed wave, bytes32 root);
    event Claimed(uint256 indexed wave, address indexed account, uint256 amount);

    error NotAdmin();
    error NotPendingAdmin();
    error NotPublisher();
    error NotGuardian();
    error IsPaused();
    error ZeroAddress();
    error BadParams();
    error WaveNotClosed(uint256 closesAt);
    error WaveExists();
    error AboveWaveCap(uint256 cap);
    error AboveLifetimeCap(uint256 room);
    error NotClaimable();
    error AlreadyClaimed();
    error AboveUserCap(uint256 cap);
    error InvalidProof();
    error NothingPending();

    constructor(
        IERC20 token_,
        uint256 reserve_,
        uint64 start_,
        uint64 waveLength_,
        uint64 challengeWindow_,
        address admin_,
        address publisher_,
        address guardian_
    ) {
        if (address(token_) == address(0) || admin_ == address(0) || publisher_ == address(0) || guardian_ == address(0)) {
            revert ZeroAddress();
        }
        if (reserve_ == 0 || waveLength_ == 0 || reserve_ > type(uint128).max) revert BadParams();
        token = token_;
        reserve = reserve_;
        waveCap = (reserve_ * WAVE_CAP_BPS) / 10_000;
        start = start_;
        waveLength = waveLength_;
        challengeWindow = challengeWindow_;
        admin = admin_;
        publisher = publisher_;
        guardian = guardian_;
        emit AdminTransferred(address(0), admin_);
        emit PublisherSet(publisher_);
        emit GuardianSet(guardian_);
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    /// @notice Unix time at which wave `wave` (1-based) closes and may be published.
    function waveEnd(uint256 wave) public view returns (uint256) {
        return uint256(start) + wave * waveLength;
    }

        /// @notice Virtual challenge clock: wall time minus all paused time, so it
    ///         freezes while paused — the same rule as the mining vaults, where
    ///         paused time does not count against the challenge window.
    function _challengeNow() private view returns (uint256) {
        return block.timestamp - (totalPaused + (paused ? block.timestamp - pausedAt : 0));
    }

    /// @notice Wall-clock time at which `wave` becomes claimable. The stored
    ///         `claimableAt` is in virtual (pause-excluded) time; this projects
    ///         it back to wall time, so while paused the projection keeps moving
    ///         forward with the clock and only settles once unpaused.
    function claimableAtOf(uint256 wave) external view returns (uint256) {
        return uint256(waves[wave].claimableAt) + totalPaused + (paused ? block.timestamp - pausedAt : 0);
    }

    /// @notice The Merkle leaf for a claim; pair hashing is OpenZeppelin's (sorted pairs).
    function leaf(uint256 wave, address account, uint256 amount) public pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(wave, account, amount))));
    }

    function publishWave(uint256 wave, bytes32 root, uint128 total, uint128 perUserCap) external whenNotPaused {
        if (msg.sender != publisher) revert NotPublisher();
        if (wave == 0 || root == bytes32(0) || total == 0 || perUserCap == 0 || perUserCap > total) revert BadParams();
        uint256 closes = waveEnd(wave);
        if (block.timestamp < closes) revert WaveNotClosed(closes);
        if (waves[wave].root != bytes32(0)) revert WaveExists();
        if (total > waveCap) revert AboveWaveCap(waveCap);
        uint256 room = reserve - totalDeclared;
        if (total > room) revert AboveLifetimeCap(room);

        uint64 claimableAt = uint64(_challengeNow()) + challengeWindow;
        totalDeclared += total;
        waves[wave] = Wave(root, total, 0, perUserCap, claimableAt);
        emit WavePublished(wave, root, total, perUserCap, uint64(block.timestamp) + challengeWindow);
    }

    /// @notice The guardian rejects a wave during its challenge window; the publisher may then post a corrected one.
    function veto(uint256 wave) external {
        if (msg.sender != guardian) revert NotGuardian();
        Wave memory w = waves[wave];
        if (w.root == bytes32(0) || _challengeNow() >= w.claimableAt) revert NothingPending();
        totalDeclared -= w.total;
        delete waves[wave];
        emit WaveVetoed(wave, w.root);
    }

    /// @notice Pays `account` its amount in `wave`, once. Anyone may submit; tokens go to `account`.
    function claim(uint256 wave, address account, uint256 amount, bytes32[] calldata proof) external whenNotPaused {
        Wave storage w = waves[wave];
        if (w.root == bytes32(0) || _challengeNow() < w.claimableAt) revert NotClaimable();
        if (hasClaimed[wave][account]) revert AlreadyClaimed();
        if (amount == 0 || amount > w.perUserCap) revert AboveUserCap(w.perUserCap);
        if (!MerkleProof.verifyCalldata(proof, w.root, leaf(wave, account, amount))) revert InvalidProof();
        // Defence in depth: a wave never pays more than it declared, the vault never more than its reserve.
        if (uint256(w.claimed) + amount > w.total) revert AboveWaveCap(w.total);
        if (totalClaimed + amount > reserve) revert AboveLifetimeCap(reserve - totalClaimed);

        hasClaimed[wave][account] = true;
        w.claimed += uint128(amount);
        totalClaimed += amount;
        emit Claimed(wave, account, amount);
        token.safeTransfer(account, amount);
    }

    // ── roles ───────────────────────────────────────────────────────────────────────────────────────────────

    function setPublisher(address publisher_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (publisher_ == address(0)) revert ZeroAddress();
        publisher = publisher_;
        emit PublisherSet(publisher_);
    }

    function setGuardian(address guardian_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (guardian_ == address(0)) revert ZeroAddress();
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Step 1 of an admin handover; the new admin must call `acceptAdmin`.
    function transferAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next == address(0)) revert ZeroAddress();
        pendingAdmin = next;
        emit AdminTransferStarted(admin, next);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    function pause() external {
        if (msg.sender != guardian) revert NotGuardian();
        if (!paused) {
            paused = true;
            pausedAt = uint64(block.timestamp);
        }
        emit Paused(true);
    }

    function unpause() external {
        if (msg.sender != admin) revert NotAdmin();
        if (paused) {
            paused = false;
            totalPaused += block.timestamp - pausedAt;
            pausedAt = 0;
        }
        emit Paused(false);
    }
}
