// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title DRIVE mining vault
/// @notice Holds a DRIVE mining reserve and pays it out over 369 years, only against verified work. DRIVE has a fixed supply; this contract never mints. It is funded once by a transfer.
///
///         Emission: a cumulative ceiling per year (370 values, computed off-chain by
///         packages/protocol/src/emission.ts), linear by day inside each year. Nothing can be claimed above
///         `unlocked(now)`; unused capacity stays in the vault. The table may stay flat after some year: the
///         utility vault halves every 36.9 years over 369 years (`emissionTable`), the knowledge vault releases
///         its whole reserve in the first year from `start` (`firstYearTable`: [0, R, R, … R]), so `start` is the
///         day governance opens it, never earlier.
///
///         Settlement: once per epoch the evaluator committee signs (EIP-712) a Merkle root of CUMULATIVE
///         entitlements (account → total earned since genesis, in wei) with its total, the hash of the off-chain
///         reward-batch proof, the root it builds on and an expiry. After a challenge window, during which the
///         guardian can veto it, the root becomes final and anyone can claim `earned − alreadyClaimed` for an
///         account with one proof, however many epochs it covers.
///
/// @dev No function moves tokens except `claim` and `claimNote`, and each pays out only what a finalized root proves
///      (no withdraw, no sweep, no mint). The admin (the DAO timelock) manages the committee and the
///      guardian, two-step; the guardian can pause and veto, never pay. While paused the challenge clock stops.
///      Epochs are consecutive (each proposal is lastEpoch + 1), so no single root can exhaust the epoch space.
/// @dev What the vault needs from RegistryAnchor: the head of the last anchored succinct-chain checkpoint.
interface IRegistryHead {
    function latestHead() external view returns (bytes32);
}

contract MiningVault is EIP712 {
    using SafeERC20 for IERC20;

    uint256 public constant YEARS = 369;
    uint256 public constant DAYS_PER_YEAR = 365;
    uint256 public constant MAX_COMMITTEE = 16;
    uint64 public constant MIN_CHALLENGE_WINDOW = 1 hours;
    uint64 public constant MAX_CHALLENGE_WINDOW = 30 days;
    bytes32 public constant ROOT_TYPEHASH = keccak256(
        "Root(uint64 epoch,bytes32 root,uint256 cumulativeTotal,bytes32 proofHash,uint64 prevEpoch,bytes32 prevRoot,uint64 validUntil)"
    );
    /// @notice A root bound to the registry state it was computed from (only adjudicated evidence is consumed). `registryHead` must be the anchored succinct-chain head at proposal time.
    bytes32 public constant ANCHORED_ROOT_TYPEHASH = keccak256(
        "AnchoredRoot(uint64 epoch,bytes32 root,uint256 cumulativeTotal,bytes32 proofHash,bytes32 registryHead,uint64 prevEpoch,bytes32 prevRoot,uint64 validUntil)"
    );
    /// @notice What a note's one-time key signs to spend it (unlinkable rewards).
    bytes32 public constant NOTE_CLAIM_TYPEHASH = keccak256("NoteClaim(uint64 epoch,uint256 amount,address recipient)");

    IERC20 public immutable token;
    /// @notice The whole mining reserve, in wei; equals the last entry of the cumulative table.
    uint256 public immutable reserve;
    /// @notice Start of day 0 (unix seconds).
    uint64 public immutable start;
    /// @notice Seconds between a root being proposed and it becoming final (not counting paused time).
    uint64 public immutable challengeWindow;

    uint256[YEARS + 1] private _cumulative;

    address public admin;
    address public pendingAdmin;
    address public guardian;
    bool public paused;
    uint64 public pausedAt;

    address[] private _committee;
    mapping(address => bool) public isEvaluator;
    uint256 public threshold;

    struct Root {
        bytes32 root;
        uint256 cumulativeTotal;
        bytes32 proofHash;
        uint64 epoch;
        uint64 finalAt;
    }

    Root public pending;
    Root public current;
    /// @notice The last epoch number proposed (vetoed ones included); the next proposal must be lastEpoch + 1.
    uint64 public lastEpoch;

    mapping(address => uint256) public claimed;
    uint256 public totalClaimed;

    /// @notice The final root of each epoch, so a note issued in an old epoch stays claimable against its own root.
    mapping(uint64 => bytes32) public rootOf;
    /// @notice Note leaves already paid; a note is spent once, whoever presents it.
    mapping(bytes32 => bool) public noteSpent;

    /// @notice The RegistryAnchor this vault is bound to. Zero until set; once set, every proposal must carry the
    ///         anchored head (`proposeAnchored`) and `propose` is refused. Set by the admin, never unset.
    address public registryAnchor;
    /// @notice The registry head each anchored epoch was computed from.
    mapping(uint64 => bytes32) public registryHeadOf;

    event AdminTransferStarted(address indexed previous, address indexed next);
    event AdminTransferred(address indexed previous, address indexed next);
    event GuardianSet(address indexed guardian);
    event CommitteeSet(address[] evaluators, uint256 threshold);
    event Proposed(uint64 indexed epoch, bytes32 root, uint256 cumulativeTotal, bytes32 proofHash, uint64 finalAt);
    event Vetoed(uint64 indexed epoch, bytes32 root);
    event PendingCleared(uint64 indexed epoch, bytes32 root);
    event Finalized(uint64 indexed epoch, bytes32 root, uint256 cumulativeTotal);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative);
    event NoteClaimed(uint64 indexed epoch, bytes32 indexed leaf, uint256 amount, address recipient);
    event Paused(bool paused);
    event RegistryAnchorSet(address indexed anchor);
    event ProposedAnchored(uint64 indexed epoch, bytes32 root, bytes32 registryHead);

    error NotAdmin();
    error NotPendingAdmin();
    error NotGuardian();
    error IsPaused();
    error BadTable();
    error BadCommittee();
    error BadWindow();
    error EpochNotNext(uint64 expected);
    error PendingOpen();
    error NothingPending();
    error TotalDecreases();
    error AboveUnlocked(uint256 unlocked);
    error NotEnoughSignatures(uint256 valid);
    error TooManySignatures();
    error SignatureExpired();
    error InvalidProof();
    error NothingToClaim();
    error EpochNotFinal(uint64 epoch);
    error NoteSpent();
    error InvalidSignature();
    error ZeroAddress();
    error AnchorRequired();
    error AnchorNotSet();
    error AnchorAlreadySet();
    error NoAnchoredHead();
    error RegistryHeadMismatch(bytes32 anchored);

    constructor(
        IERC20 token_,
        uint256[YEARS + 1] memory cumulative_,
        uint64 start_,
        uint64 challengeWindow_,
        address admin_,
        address guardian_,
        address[] memory evaluators_,
        uint256 threshold_,
        address registryAnchor_
    ) EIP712("DRIVE MiningVault", "2") {
        if (address(token_) == address(0) || guardian_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (challengeWindow_ < MIN_CHALLENGE_WINDOW || challengeWindow_ > MAX_CHALLENGE_WINDOW) revert BadWindow();
        // starts at zero, never decreases, releases something in year 1 (a flat tail is allowed: first-year vaults)
        if (cumulative_[0] != 0 || cumulative_[1] == 0) revert BadTable();
        for (uint256 y = 1; y <= YEARS; y++) if (cumulative_[y] < cumulative_[y - 1]) revert BadTable();
        token = token_;
        _cumulative = cumulative_;
        reserve = cumulative_[YEARS];
        start = start_;
        challengeWindow = challengeWindow_;
        admin = admin_;
        guardian = guardian_;
        _setCommittee(evaluators_, threshold_);
        emit AdminTransferred(address(0), admin_);
        emit GuardianSet(guardian_);
        // Bound at genesis: this vault never accepts a root that does not name the anchored registry head.
        if (registryAnchor_ != address(0)) {
            _probeAnchor(registryAnchor_);
            registryAnchor = registryAnchor_;
            emit RegistryAnchorSet(registryAnchor_);
        }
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

    /// @notice Cumulative ceiling at the end of year `y` (0 … 369), in wei.
    function cumulativeAt(uint256 y) external view returns (uint256) {
        return _cumulative[y];
    }

    /// @notice Total releasable at unix time `t`: the ceiling through the current day, linear inside a year.
    function unlocked(uint256 t) public view returns (uint256) {
        if (t < start) return 0;
        uint256 day = (t - start) / 1 days + 1; // the running day counts as released
        uint256 y = day / DAYS_PER_YEAR;
        if (y >= YEARS) return reserve;
        uint256 lo = _cumulative[y];
        return lo + ((_cumulative[y + 1] - lo) * (day % DAYS_PER_YEAR)) / DAYS_PER_YEAR;
    }

    // ── settlement ──────────────────────────────────────────────────────────────────────────────────────────

    /// @notice The EIP-712 digest each evaluator signs for a proposal made on top of the current final root.
    function digest(uint64 epoch, bytes32 root, uint256 cumulativeTotal, bytes32 proofHash, uint64 validUntil)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ROOT_TYPEHASH, epoch, root, cumulativeTotal, proofHash, current.epoch, current.root, validUntil
                )
            )
        );
    }

    /// @notice The EIP-712 digest for a proposal bound to the anchored registry head.
    function anchoredDigest(
        uint64 epoch,
        bytes32 root,
        uint256 cumulativeTotal,
        bytes32 proofHash,
        bytes32 registryHead,
        uint64 validUntil
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ANCHORED_ROOT_TYPEHASH, epoch, root, cumulativeTotal, proofHash, registryHead, current.epoch, current.root, validUntil
                )
            )
        );
    }

    /// @notice Proposes the cumulative entitlement root of epoch `lastEpoch + 1`, signed by at least `threshold`
    ///         evaluators over the current final root, before `validUntil`. Refused once the vault is bound to a
    ///         registry: then the root must say which registry state it consumed (`proposeAnchored`).
    function propose(
        uint64 epoch,
        bytes32 root,
        uint256 cumulativeTotal,
        bytes32 proofHash,
        uint64 validUntil,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (registryAnchor != address(0)) revert AnchorRequired();
        _propose(epoch, root, cumulativeTotal, proofHash, validUntil, digest(epoch, root, cumulativeTotal, proofHash, validUntil), signatures);
    }

    /// @notice Like `propose`, bound to the registry: `registryHead` must equal the anchor's latest head, so a
    ///         batch can only be settled against evidence the succinct chain has already committed to.
    function proposeAnchored(
        uint64 epoch,
        bytes32 root,
        uint256 cumulativeTotal,
        bytes32 proofHash,
        bytes32 registryHead,
        uint64 validUntil,
        bytes[] calldata signatures
    ) external whenNotPaused {
        if (registryAnchor == address(0)) revert AnchorNotSet();
        bytes32 anchored = IRegistryHead(registryAnchor).latestHead();
        if (anchored == bytes32(0)) revert NoAnchoredHead();
        if (registryHead != anchored) revert RegistryHeadMismatch(anchored);
        _propose(
            epoch, root, cumulativeTotal, proofHash, validUntil,
            anchoredDigest(epoch, root, cumulativeTotal, proofHash, registryHead, validUntil), signatures
        );
        registryHeadOf[epoch] = registryHead;
        emit ProposedAnchored(epoch, root, registryHead);
    }

    function _propose(
        uint64 epoch,
        bytes32 root,
        uint256 cumulativeTotal,
        bytes32 proofHash,
        uint64 validUntil,
        bytes32 message,
        bytes[] calldata signatures
    ) private {
        finalize();
        if (pending.finalAt != 0) revert PendingOpen();
        if (epoch != lastEpoch + 1) revert EpochNotNext(lastEpoch + 1);
        if (block.timestamp > validUntil) revert SignatureExpired();
        if (cumulativeTotal < current.cumulativeTotal) revert TotalDecreases();
        uint256 cap = unlocked(block.timestamp);
        if (cumulativeTotal > cap) revert AboveUnlocked(cap);
        if (signatures.length > _committee.length) revert TooManySignatures();

        uint256 valid;
        address[] memory seen = new address[](signatures.length);
        for (uint256 i = 0; i < signatures.length; i++) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(message, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || !isEvaluator[signer]) continue;
            bool dup;
            for (uint256 j = 0; j < valid; j++) if (seen[j] == signer) dup = true;
            if (dup) continue;
            seen[valid++] = signer;
        }
        if (valid < threshold) revert NotEnoughSignatures(valid);

        uint64 finalAt = uint64(block.timestamp) + challengeWindow;
        pending = Root(root, cumulativeTotal, proofHash, epoch, finalAt);
        lastEpoch = epoch;
        emit Proposed(epoch, root, cumulativeTotal, proofHash, finalAt);
    }

    /// @notice Makes the pending root current once its challenge window has passed. Anyone may call it; it does
    ///         nothing while the vault is paused (the challenge clock is stopped).
    function finalize() public {
        if (paused) return;
        Root memory p = pending;
        if (p.finalAt == 0 || block.timestamp < p.finalAt) return;
        current = p;
        rootOf[p.epoch] = p.root;
        delete pending;
        emit Finalized(p.epoch, p.root, p.cumulativeTotal);
    }

    /// @notice The guardian rejects a pending root during its challenge window (paused time does not count).
    function veto() external {
        if (msg.sender != guardian) revert NotGuardian();
        Root memory p = pending;
        uint256 clock = paused ? pausedAt : block.timestamp;
        if (p.finalAt == 0 || clock >= p.finalAt) revert NothingPending();
        delete pending;
        // The epoch number stays used; a corrected root comes as the next epoch.
        emit Vetoed(p.epoch, p.root);
    }

    /// @notice Pays `account` everything it earned up to the current root and has not claimed yet.
    /// @param cumulativeAmount the account's total entitlement since genesis, as committed in the root
    function claim(address account, uint256 cumulativeAmount, bytes32[] calldata proof) external whenNotPaused {
        finalize();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, cumulativeAmount))));
        if (!MerkleProof.verifyCalldata(proof, current.root, leaf)) revert InvalidProof();
        uint256 already = claimed[account];
        if (cumulativeAmount <= already) revert NothingToClaim();
        uint256 amount = cumulativeAmount - already;
        claimed[account] = cumulativeAmount;
        totalClaimed += amount;
        // Defence in depth: a root can never pay out more than it declared or than has unlocked.
        if (totalClaimed > current.cumulativeTotal) revert AboveUnlocked(current.cumulativeTotal);
        token.safeTransfer(account, amount);
        emit Claimed(account, amount, cumulativeAmount);
    }

    /// @notice The EIP-712 digest a note's one-time key signs to pay `recipient`.
    function noteClaimDigest(uint64 epoch, uint256 amount, address recipient) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(NOTE_CLAIM_TYPEHASH, epoch, amount, recipient)));
    }

    /// @notice Spends one note: a leaf (noteAddress, epoch, amount) of the final root of `epoch`, signed by the note's
    ///         one-time key, paid to whichever `recipient` the signer names. The note address appears on chain once;
    ///         nothing links it to another epoch or to a wallet (see miningNotes.ts for the derivation).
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
        token.safeTransfer(recipient, amount);
        emit NoteClaimed(epoch, leaf, amount, recipient);
    }

    // ── roles ───────────────────────────────────────────────────────────────────────────────────────────────

    function evaluators() external view returns (address[] memory) {
        return _committee;
    }

    /// @notice Replaces the committee. A pending root signed by the old committee is dropped.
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

    /// @notice Step 1 of an admin handover; the new admin must call `acceptAdmin`.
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

    /// @notice Binds the vault to a RegistryAnchor; from then on only anchored proposals are accepted. Once.
    function setRegistryAnchor(address anchor) external onlyAdmin {
        if (anchor == address(0)) revert ZeroAddress();
        if (registryAnchor != address(0)) revert AnchorAlreadySet();
        _probeAnchor(anchor);
        registryAnchor = anchor;
        emit RegistryAnchorSet(anchor);
    }

    /// @dev The binding is one-way, so the anchor must answer `latestHead()` before it is taken: an
    ///      address with no code (or the wrong contract, this vault included) would make every
    ///      `proposeAnchored` revert for ever, with no way to unbind it.
    function _probeAnchor(address anchor) private view {
        try IRegistryHead(anchor).latestHead() returns (bytes32) {} catch {
            revert ZeroAddress();
        }
    }

    /// @notice The guardian or the admin can stop proposals, finalization and claims (an emergency, or a vault
    ///         that must stay closed until a gate is passed, e.g. Knowledge Mining before the comparative
    ///         experiment); only the admin resumes.
    function pause() external {
        if (msg.sender != guardian && msg.sender != admin) revert NotGuardian();
        if (paused) return;
        paused = true;
        pausedAt = uint64(block.timestamp);
        emit Paused(true);
    }

    /// @notice Resumes; a pending root's challenge window is extended by the time spent paused.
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
