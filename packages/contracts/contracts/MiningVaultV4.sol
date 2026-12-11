// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface IRegistryHeadV4 {
    function latestHead() external view returns (bytes32);
}

/// @notice What the vault needs from StakingVault: bonds, and slashing for a proved fault.
interface IStakingBond {
    function isBonded(address account, bool evaluator) external view returns (bool);
    function slash(address account, bytes32 reason) external returns (uint256);
}

/// @title DRIVE mining vault, v4
/// @notice MiningVault (369-year cumulative table, evaluator-signed cumulative Merkle roots, challenge window,
///         guardian veto, unlinkable notes) plus the v4 economy rules:
///           - growth gate (Filecoin's baseline model): of what the table has unlocked, 30% is payable for verified
///             work at once, the other 70% only in proportion to the proved network power (bytes of proved storage,
///             signed by the committee with each root; the vault keeps the highest value ever finalized) against a
///             baseline that starts at `baseline0` and doubles every year. What is not payable yet stays in the vault;
///             nothing is ever lost or minted;
///           - bonds: only evaluators with the evaluator bond staked count as signers; only accounts with the node
///             bond staked can claim (when `staking` is set);
///           - per-account cap from day 0: no account is ever paid more than 3.69% of what the table has unlocked
///             (3.69% of each day, summed); the rest of its leaf waits until the ceiling grows;
///           - an evaluator who signs two different claims (root, totals, proof) for the same epoch on the same parent is
///             slashed (3.69% of its stake, by StakingVault), once per epoch; re-signing the same claim is not.
/// @dev The registry anchor and the staking vault are fixed at construction. No function moves tokens except the
///      two claims. The admin (DAO high-risk timelock) manages the committee and the guardian, two-step.
contract MiningVaultV4 is EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant YEARS = 369;
    uint256 public constant DAYS_PER_YEAR = 365;
    uint256 public constant MAX_COMMITTEE = 16;
    uint256 public constant IMMEDIATE_BPS = 3_000;
    uint256 public constant ACCOUNT_CAP_BPS = 369;
    /// @notice The baseline stops doubling after this many years (2^128 × baseline0 is beyond any network).
    uint256 public constant MAX_BASELINE_DOUBLINGS = 128;
    uint64 public constant MIN_CHALLENGE_WINDOW = 1 hours;
    uint64 public constant MAX_CHALLENGE_WINDOW = 30 days;
    bytes32 public constant ROOT_TYPEHASH = keccak256(
        "RootV4(uint64 epoch,bytes32 root,uint256 cumulativeTotal,bytes32 proofHash,bytes32 registryHead,uint256 provedPower,uint64 prevEpoch,bytes32 prevRoot,uint64 validUntil)"
    );
    bytes32 public constant NOTE_CLAIM_TYPEHASH = keccak256("NoteClaim(uint64 epoch,uint256 amount,address recipient)");

    IERC20 public immutable token;
    uint256 public immutable reserve;
    uint64 public immutable start;
    uint64 public immutable challengeWindow;
    /// @notice Proved bytes that unlock the whole 70% in year 0; doubles each year. Zero: no growth gate (the
    ///         knowledge vault, whose work is not storage).
    uint256 public immutable baseline0;
    address public immutable registryAnchor;
    IStakingBond public immutable staking;

    uint256[YEARS + 1] private _cumulative;

    address public admin;
    address public pendingAdmin;
    address public guardian;
    bool public paused;
    uint64 public pausedAt;

    address[] private _committee;
    mapping(address => bool) public isEvaluator;
    uint256 public threshold;

    struct Proposal {
        uint64 epoch;
        bytes32 root;
        uint256 cumulativeTotal;
        bytes32 proofHash;
        bytes32 registryHead;
        uint256 provedPower;
        uint64 validUntil;
    }

    struct Root {
        bytes32 root;
        uint256 cumulativeTotal;
        bytes32 proofHash;
        uint256 provedPower;
        uint64 epoch;
        uint64 finalAt;
    }

    Root public pending;
    Root public current;
    uint64 public lastEpoch;
    /// @notice The highest proved power ever finalized: growth unlocked once is never taken back.
    uint256 public maxPower;

    mapping(address => uint256) public claimed;
    uint256 public totalClaimed;
    mapping(uint64 => bytes32) public rootOf;
    mapping(bytes32 => bool) public noteSpent;
    mapping(uint64 => bytes32) public registryHeadOf;
    mapping(bytes32 => bool) public equivocationPunished;

    /// @notice Distinct wallets ever paid (an on-chain growth metric read by LiquidityManager).
    uint256 public distinctWallets;
    mapping(address => bool) public everPaid;

    event AdminTransferStarted(address indexed previous, address indexed next);
    event AdminTransferred(address indexed previous, address indexed next);
    event GuardianSet(address indexed guardian);
    event CommitteeSet(address[] evaluators, uint256 threshold);
    event Proposed(uint64 indexed epoch, bytes32 root, uint256 cumulativeTotal, bytes32 proofHash, bytes32 registryHead, uint256 provedPower, uint64 finalAt);
    event Vetoed(uint64 indexed epoch, bytes32 root);
    event PendingCleared(uint64 indexed epoch, bytes32 root);
    event Finalized(uint64 indexed epoch, bytes32 root, uint256 cumulativeTotal, uint256 maxPower);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative);
    event NoteClaimed(uint64 indexed epoch, bytes32 indexed leaf, uint256 amount, address recipient);
    event Paused(bool paused);
    event Equivocation(address indexed evaluator, uint64 indexed epoch, uint256 slashed);

    error NotAdmin();
    error NotPendingAdmin();
    error NotGuardian();
    error IsPaused();
    error BadTable();
    error BadCommittee();
    error BadWindow();
    error BadBaseline();
    error EpochNotNext(uint64 expected);
    error PendingOpen();
    error NothingPending();
    error TotalDecreases();
    error AboveUnlocked(uint256 payable_);
    error NotEnoughSignatures(uint256 valid);
    error TooManySignatures();
    error SignatureExpired();
    error InvalidProof();
    error NothingToClaim();
    error EpochNotFinal(uint64 epoch);
    error NoteSpent();
    error InvalidSignature();
    error ZeroAddress();
    error NoAnchoredHead();
    error RegistryHeadMismatch(bytes32 anchored);
    error NotBonded();
    error NotEquivocation();
    error AlreadyPunished();
    error NoStaking();

    constructor(
        IERC20 token_,
        uint256[YEARS + 1] memory cumulative_,
        uint64 start_,
        uint64 challengeWindow_,
        address admin_,
        address guardian_,
        address[] memory evaluators_,
        uint256 threshold_,
        address registryAnchor_,
        IStakingBond staking_,
        uint256 baseline0_
    ) EIP712("DRIVE MiningVault", "4") {
        if (address(token_) == address(0) || guardian_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (challengeWindow_ < MIN_CHALLENGE_WINDOW || challengeWindow_ > MAX_CHALLENGE_WINDOW) revert BadWindow();
        if (baseline0_ > type(uint128).max) revert BadBaseline();
        if (cumulative_[0] != 0 || cumulative_[1] == 0) revert BadTable();
        for (uint256 y = 1; y <= YEARS; y++) if (cumulative_[y] < cumulative_[y - 1]) revert BadTable();
        token = token_;
        _cumulative = cumulative_;
        reserve = cumulative_[YEARS];
        start = start_;
        challengeWindow = challengeWindow_;
        admin = admin_;
        guardian = guardian_;
        // Both bindings are immutable, so each must answer before it is taken: an address with no
        // code (or the wrong contract, this vault included) would make every proposal or claim
        // revert for ever. Zero stays allowed: no anchor, no bond gate.
        if (registryAnchor_ != address(0)) {
            try IRegistryHeadV4(registryAnchor_).latestHead() returns (bytes32) {} catch {
                revert ZeroAddress();
            }
        }
        if (address(staking_) != address(0)) {
            try staking_.isBonded(address(0), false) returns (bool) {} catch {
                revert ZeroAddress();
            }
        }
        registryAnchor = registryAnchor_;
        staking = staking_;
        baseline0 = baseline0_;
        _setCommittee(evaluators_, threshold_);
        emit AdminTransferred(address(0), admin_);
        emit GuardianSet(guardian_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    // ── emission ────────────────────────────────────────────────────────────────────────────────────────────

    function cumulativeAt(uint256 y) external view returns (uint256) {
        return _cumulative[y];
    }

    /// @notice The table's ceiling at unix time `t`: through the current day, linear inside a year.
    function unlocked(uint256 t) public view returns (uint256) {
        if (t < start) return 0;
        uint256 day = (t - start) / 1 days + 1;
        uint256 y = day / DAYS_PER_YEAR;
        if (y >= YEARS) return reserve;
        uint256 lo = _cumulative[y];
        return lo + ((_cumulative[y + 1] - lo) * (day % DAYS_PER_YEAR)) / DAYS_PER_YEAR;
    }

    /// @notice Proved bytes that unlock the whole growth part at time `t`: baseline0 doubling every year, linear inside
    ///         a year (a piecewise-linear doubling, slightly below the exponential between year boundaries).
    function baselineAt(uint256 t) public view returns (uint256) {
        if (t <= start) return baseline0;
        uint256 elapsed = t - start;
        uint256 y = elapsed / (DAYS_PER_YEAR * 1 days);
        if (y >= MAX_BASELINE_DOUBLINGS) y = MAX_BASELINE_DOUBLINGS;
        uint256 b = baseline0 << y;
        if (y == MAX_BASELINE_DOUBLINGS) return b;
        uint256 into = elapsed % (DAYS_PER_YEAR * 1 days);
        return b + (b * into) / (DAYS_PER_YEAR * 1 days);
    }

    /// @notice What may be paid in all at time `t` with proved power `power`: 30% of the table at once, plus 70% of it
    ///         scaled by min(power, baseline) / baseline.
    function payableAt(uint256 t, uint256 power) public view returns (uint256) {
        uint256 u = unlocked(t);
        if (baseline0 == 0) return u;
        uint256 immediate = (u * IMMEDIATE_BPS) / 10_000;
        uint256 growth = u - immediate;
        uint256 base = baselineAt(t);
        if (power >= base) return u;
        return immediate + (growth * power) / base;
    }

    /// @notice The most one account can ever have been paid at time `t`: 3.69% of the table.
    function accountCap(uint256 t) public view returns (uint256) {
        return (unlocked(t) * ACCOUNT_CAP_BPS) / 10_000;
    }

    // ── settlement ──────────────────────────────────────────────────────────────────────────────────────────

    /// @notice The EIP-712 digest each evaluator signs for proposal `p` on top of the parent (prevEpoch, prevRoot).
    function digestOn(Proposal calldata p, uint64 prevEpoch, bytes32 prevRoot) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ROOT_TYPEHASH, p.epoch, p.root, p.cumulativeTotal, p.proofHash, p.registryHead, p.provedPower,
                    prevEpoch, prevRoot, p.validUntil
                )
            )
        );
    }

    /// @notice The digest for a proposal on top of the current final root.
    function digest(Proposal calldata p) public view returns (bytes32) {
        return digestOn(p, current.epoch, current.root);
    }

    /// @notice Proposes epoch `lastEpoch + 1`: a cumulative entitlement root and the network's proved power, signed by
    ///         at least `threshold` bonded evaluators over the current final root. With a registry anchor the root must
    ///         name the anchored head; without one, `registryHead` must be zero.
    function propose(Proposal calldata p, bytes[] calldata signatures) external whenNotPaused {
        finalize();
        if (registryAnchor != address(0)) {
            bytes32 anchored = IRegistryHeadV4(registryAnchor).latestHead();
            if (anchored == bytes32(0)) revert NoAnchoredHead();
            if (p.registryHead != anchored) revert RegistryHeadMismatch(anchored);
        } else if (p.registryHead != bytes32(0)) {
            revert RegistryHeadMismatch(bytes32(0));
        }
        if (pending.finalAt != 0) revert PendingOpen();
        if (p.epoch != lastEpoch + 1) revert EpochNotNext(lastEpoch + 1);
        if (block.timestamp > p.validUntil) revert SignatureExpired();
        if (p.cumulativeTotal < current.cumulativeTotal) revert TotalDecreases();
        uint256 power = p.provedPower > maxPower ? p.provedPower : maxPower;
        uint256 cap = payableAt(block.timestamp, power);
        if (p.cumulativeTotal > cap) revert AboveUnlocked(cap);
        if (signatures.length > _committee.length) revert TooManySignatures();

        bytes32 message = digest(p);
        uint256 valid;
        address[] memory seen = new address[](signatures.length);
        for (uint256 i = 0; i < signatures.length; i++) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(message, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || !isEvaluator[signer]) continue;
            if (address(staking) != address(0) && !staking.isBonded(signer, true)) continue;
            bool dup;
            for (uint256 j = 0; j < valid; j++) if (seen[j] == signer) dup = true;
            if (dup) continue;
            seen[valid++] = signer;
        }
        if (valid < threshold) revert NotEnoughSignatures(valid);

        uint64 finalAt = uint64(block.timestamp) + challengeWindow;
        pending = Root(p.root, p.cumulativeTotal, p.proofHash, p.provedPower, p.epoch, finalAt);
        lastEpoch = p.epoch;
        registryHeadOf[p.epoch] = p.registryHead;
        emit Proposed(p.epoch, p.root, p.cumulativeTotal, p.proofHash, p.registryHead, p.provedPower, finalAt);
    }

    function finalize() public {
        if (paused) return;
        Root memory p = pending;
        if (p.finalAt == 0 || block.timestamp < p.finalAt) return;
        current = p;
        rootOf[p.epoch] = p.root;
        if (p.provedPower > maxPower) maxPower = p.provedPower;
        delete pending;
        emit Finalized(p.epoch, p.root, p.cumulativeTotal, maxPower);
    }

    function veto() external {
        if (msg.sender != guardian) revert NotGuardian();
        Root memory p = pending;
        uint256 clock = paused ? pausedAt : block.timestamp;
        if (p.finalAt == 0 || clock >= p.finalAt) revert NothingPending();
        delete pending;
        emit Vetoed(p.epoch, p.root);
    }

    /// @notice Pays `account` what it earned up to the current root and has not been paid, within its cap.
    function claim(address account, uint256 cumulativeAmount, bytes32[] calldata proof) external whenNotPaused {
        finalize();
        if (address(staking) != address(0) && !staking.isBonded(account, false)) revert NotBonded();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, cumulativeAmount))));
        if (!MerkleProof.verifyCalldata(proof, current.root, leaf)) revert InvalidProof();
        uint256 cap = accountCap(block.timestamp);
        uint256 entitled = cumulativeAmount < cap ? cumulativeAmount : cap;
        uint256 already = claimed[account];
        if (entitled <= already) revert NothingToClaim();
        uint256 amount = entitled - already;
        claimed[account] = entitled;
        totalClaimed += amount;
        if (totalClaimed > current.cumulativeTotal) revert AboveUnlocked(current.cumulativeTotal);
        _count(account);
        token.safeTransfer(account, amount);
        emit Claimed(account, amount, entitled);
    }

    function noteClaimDigest(uint64 epoch, uint256 amount, address recipient) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(NOTE_CLAIM_TYPEHASH, epoch, amount, recipient)));
    }

    /// @notice Spends one unlinkable note (see MiningVault). Notes carry no account, so the evaluators apply the
    ///         per-account cap and the bond when they issue them.
    function claimNote(uint64 epoch, uint256 amount, address recipient, bytes32[] calldata proof, bytes calldata signature)
        external
        whenNotPaused
    {
        finalize();
        if (recipient == address(0)) revert ZeroAddress();
        bytes32 root = rootOf[epoch];
        if (root == bytes32(0)) revert EpochNotFinal(epoch);
        (address note, ECDSA.RecoverError err,) = ECDSA.tryRecover(noteClaimDigest(epoch, amount, recipient), signature);
        if (err != ECDSA.RecoverError.NoError || note == address(0)) revert InvalidSignature();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(note, epoch, amount))));
        if (!MerkleProof.verifyCalldata(proof, root, leaf)) revert InvalidProof();
        if (noteSpent[leaf]) revert NoteSpent();
        noteSpent[leaf] = true;
        totalClaimed += amount;
        if (totalClaimed > current.cumulativeTotal) revert AboveUnlocked(current.cumulativeTotal);
        _count(recipient);
        token.safeTransfer(recipient, amount);
        emit NoteClaimed(epoch, leaf, amount, recipient);
    }

    function _count(address a) private {
        if (everPaid[a]) return;
        everPaid[a] = true;
        distinctWallets += 1;
    }

    // ── faults ──────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Anyone may prove that an evaluator of the committee signed two conflicting proposals for the same epoch
    ///         on the same parent; the evaluator is slashed once for that epoch.
    /// @dev Conflicting means a different claim: root, cumulative total, proof hash or proved power. Signing the same
    ///      claim again with a later `validUntil` or a new `registryHead` is what `propose` requires after an expiry or
    ///      an anchor move, so it is not equivocation.
    function proveEquivocation(
        Proposal calldata a, Proposal calldata b, uint64 prevEpoch, bytes32 prevRoot, bytes calldata sigA, bytes calldata sigB
    ) external returns (uint256 slashed) {
        if (address(staking) == address(0)) revert NoStaking();
        if (a.epoch != b.epoch) revert NotEquivocation();
        if (a.root == b.root && a.cumulativeTotal == b.cumulativeTotal && a.proofHash == b.proofHash && a.provedPower == b.provedPower) {
            revert NotEquivocation();
        }
        bytes32 da = digestOn(a, prevEpoch, prevRoot);
        bytes32 db = digestOn(b, prevEpoch, prevRoot);
        if (da == db) revert NotEquivocation();
        (address sa, ECDSA.RecoverError ea,) = ECDSA.tryRecover(da, sigA);
        (address sb, ECDSA.RecoverError eb,) = ECDSA.tryRecover(db, sigB);
        if (ea != ECDSA.RecoverError.NoError || eb != ECDSA.RecoverError.NoError || sa != sb || !isEvaluator[sa]) revert NotEquivocation();
        bytes32 key = keccak256(abi.encode(sa, a.epoch));
        if (equivocationPunished[key]) revert AlreadyPunished();
        equivocationPunished[key] = true;
        slashed = staking.slash(sa, keccak256("equivocation"));
        emit Equivocation(sa, a.epoch, slashed);
    }

    // ── roles ───────────────────────────────────────────────────────────────────────────────────────────────

    function evaluators() external view returns (address[] memory) {
        return _committee;
    }

    function setCommittee(address[] calldata evaluators_, uint256 threshold_) external onlyAdmin {
        _setCommittee(evaluators_, threshold_);
        Root memory p = pending;
        if (p.finalAt != 0) {
            delete pending;
            emit PendingCleared(p.epoch, p.root);
        }
    }

    function setGuardian(address guardian_) external onlyAdmin {
        if (guardian_ == address(0)) revert ZeroAddress();
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function transferAdmin(address next) external onlyAdmin {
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
        if (msg.sender != guardian && msg.sender != admin) revert NotGuardian();
        if (paused) return;
        paused = true;
        pausedAt = uint64(block.timestamp);
        emit Paused(true);
    }

    function unpause() external onlyAdmin {
        if (!paused) return;
        paused = false;
        if (pending.finalAt != 0) pending.finalAt += uint64(block.timestamp) - pausedAt;
        pausedAt = 0;
        emit Paused(false);
    }

    function _setCommittee(address[] memory evaluators_, uint256 threshold_) private {
        if (threshold_ == 0 || threshold_ > evaluators_.length || evaluators_.length > MAX_COMMITTEE) revert BadCommittee();
        for (uint256 i = 0; i < _committee.length; i++) isEvaluator[_committee[i]] = false;
        for (uint256 i = 0; i < evaluators_.length; i++) {
            if (evaluators_[i] == address(0) || isEvaluator[evaluators_[i]]) revert BadCommittee();
            isEvaluator[evaluators_[i]] = true;
        }
        _committee = evaluators_;
        threshold = threshold_;
        emit CommitteeSet(evaluators_, threshold_);
    }
}
