// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @title Ghostdrive golden-registry anchor
/// @notice Orders and timestamps registry v2 checkpoints on Base. The recursive proof itself (o1js / Kimchi over
///         the Pasta curves) is verified off-chain by every light client against the pinned verification key; this
///         contract fixes WHICH checkpoints exist, in which order, and when.
/// @dev A checkpoint is accepted only if its base (the head/count its proof says it extends) equals the latest
///      anchored checkpoint, the count grows by at most MAX_COUNT_STEP, and at least `threshold` of the signer
///      committee signed it (EIP-712). With the circuit's rebase rule this makes the anchored history append-only:
///      a rewritten history has a different base and is rejected. `committeeHash` is the o1js committee commitment
///      that light clients compare with the proof's public input; `signers` are the same evaluators' EVM keys.
contract RegistryAnchor is EIP712 {
    struct Checkpoint {
        bytes32 head;
        uint64 count;
        bytes32 baseHead;
        uint64 baseCount;
        bytes32 proofHash;   // sha256 of the proof JSON, so clients can fetch it from anywhere and check it
        uint64 blockNumber;
        uint64 timestamp;
        address publisher;
    }

    uint256 public constant MAX_SIGNERS = 16;
    /// @notice Largest growth of the entry count in one checkpoint; keeps one bad checkpoint from exhausting uint64.
    uint64 public constant MAX_COUNT_STEP = 1 << 32;
    bytes32 public constant CHECKPOINT_TYPEHASH =
        keccak256("Checkpoint(bytes32 head,uint64 count,bytes32 baseHead,uint64 baseCount,bytes32 proofHash)");

    /// @notice Verification-key hash of drive-golden-registry-v2 that clients must use.
    bytes32 public immutable vkHash;
    /// @notice Hash of the evaluator committee whose 2-of-3 signatures every entry carries (o1js commitment).
    bytes32 public immutable committeeHash;

    address public admin;
    address public pendingAdmin;
    mapping(address => bool) public publishers;
    /// @notice How many distinct publishers must publish the same checkpoint before it is anchored. One prover node
    ///         is one point of failure and one point of lying; two independent provers reaching the same head is
    ///         the check.
    uint256 public publisherThreshold;
    /// @notice Which publishers have endorsed a checkpoint (keyed by the hash of its publish arguments).
    mapping(bytes32 => mapping(address => bool)) public endorsed;
    mapping(bytes32 => uint256) public endorsements;
    address[] private _signers;
    mapping(address => bool) public isSigner;
    uint256 public threshold;
    Checkpoint[] private _checkpoints;
    bytes32 public latestHead;
    uint64 public latestCount;

    event AdminTransferStarted(address indexed previousAdmin, address indexed newAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event PublisherSet(address indexed publisher, bool allowed);
    event SignersSet(address[] signers, uint256 threshold);
    event Anchored(uint256 indexed index, bytes32 indexed head, uint64 count, bytes32 proofHash, address publisher);
    event Endorsed(bytes32 indexed checkpointId, bytes32 indexed head, address publisher, uint256 endorsements, uint256 needed);
    event PublisherThresholdSet(uint256 threshold);

    error NotAdmin();
    error NotPendingAdmin();
    error NotPublisher();
    error DoesNotExtend(bytes32 expectedBaseHead, uint64 expectedBaseCount);
    error CountNotIncreasing();
    error CountStepTooLarge();
    error ZeroProofHash();
    error ZeroAddress();
    error BadSigners();
    error TooManySignatures();
    error NotEnoughSignatures(uint256 valid);
    error BadPublisherThreshold();
    error AlreadyEndorsed();

    /// @param admin_ The first admin. Named here, not taken from msg.sender, so a CREATE2 factory (suite v5's vanity
    ///        addresses) can deploy this contract.
    constructor(
        bytes32 vkHash_,
        bytes32 committeeHash_,
        address[] memory signers_,
        uint256 threshold_,
        uint256 publisherThreshold_,
        address admin_
    ) EIP712("Ghostdrive RegistryAnchor", "2") {
        if (admin_ == address(0)) revert ZeroAddress();
        vkHash = vkHash_;
        committeeHash = committeeHash_;
        admin = admin_;
        _setSigners(signers_, threshold_);
        _setPublisherThreshold(publisherThreshold_);
        emit AdminTransferred(address(0), admin_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /// @notice Step 1 of an admin handover; the new admin must call `acceptAdmin`.
    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        pendingAdmin = newAdmin;
        emit AdminTransferStarted(admin, newAdmin);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotPendingAdmin();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    function setPublisher(address publisher, bool allowed) external onlyAdmin {
        publishers[publisher] = allowed;
        emit PublisherSet(publisher, allowed);
    }

    function setSigners(address[] calldata signers_, uint256 threshold_) external onlyAdmin {
        _setSigners(signers_, threshold_);
    }

    function setPublisherThreshold(uint256 publisherThreshold_) external onlyAdmin {
        _setPublisherThreshold(publisherThreshold_);
    }

    /// @notice The key under which publishers endorse one checkpoint: all of its arguments, so two provers must agree
    ///         on head, count, base and proof alike.
    function checkpointId(bytes32 head, uint64 count, bytes32 baseHead, uint64 baseCount, bytes32 proofHash)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(head, count, baseHead, baseCount, proofHash));
    }

    function signers() external view returns (address[] memory) {
        return _signers;
    }

    /// @notice The EIP-712 digest the signer committee signs for one checkpoint.
    function digest(bytes32 head, uint64 count, bytes32 baseHead, uint64 baseCount, bytes32 proofHash)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(CHECKPOINT_TYPEHASH, head, count, baseHead, baseCount, proofHash)));
    }

    /// @notice Publish the next checkpoint. Its base must be the latest anchored checkpoint (zero for the first). It is
    ///         anchored once `publisherThreshold` distinct publishers have published the same arguments; until then
    ///         each call records an endorsement.
    function publish(
        bytes32 head,
        uint64 count,
        bytes32 baseHead,
        uint64 baseCount,
        bytes32 proofHash,
        bytes[] calldata signatures
    ) external {
        if (!publishers[msg.sender]) revert NotPublisher();
        if (baseHead != latestHead || baseCount != latestCount) revert DoesNotExtend(latestHead, latestCount);
        if (count <= latestCount) revert CountNotIncreasing();
        if (count - latestCount > MAX_COUNT_STEP) revert CountStepTooLarge();
        if (proofHash == bytes32(0)) revert ZeroProofHash();
        if (signatures.length > _signers.length) revert TooManySignatures();

        bytes32 message = digest(head, count, baseHead, baseCount, proofHash);
        uint256 valid;
        address[] memory seen = new address[](signatures.length);
        for (uint256 i = 0; i < signatures.length; i++) {
            (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(message, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || !isSigner[signer]) continue;
            bool dup;
            for (uint256 j = 0; j < valid; j++) if (seen[j] == signer) dup = true;
            if (dup) continue;
            seen[valid++] = signer;
        }
        if (valid < threshold) revert NotEnoughSignatures(valid);

        bytes32 id = checkpointId(head, count, baseHead, baseCount, proofHash);
        uint256 n = endorsements[id];
        if (endorsed[id][msg.sender]) {
            // The admin lowered the threshold after this endorsement was recorded, so the endorsements already
            // meet it: this re-publish finalizes the checkpoint instead of reverting AlreadyEndorsed, which
            // would leave it stuck until another distinct publisher appears.
            if (n < publisherThreshold) revert AlreadyEndorsed();
        } else {
            endorsed[id][msg.sender] = true;
            n = ++endorsements[id];
            emit Endorsed(id, head, msg.sender, n, publisherThreshold);
            if (n < publisherThreshold) return;
        }

        _checkpoints.push(Checkpoint({
            head: head, count: count, baseHead: baseHead, baseCount: baseCount, proofHash: proofHash,
            blockNumber: uint64(block.number), timestamp: uint64(block.timestamp), publisher: msg.sender
        }));
        latestHead = head;
        latestCount = count;
        emit Anchored(_checkpoints.length - 1, head, count, proofHash, msg.sender);
    }

    function checkpointCount() external view returns (uint256) {
        return _checkpoints.length;
    }

    function checkpointAt(uint256 index) external view returns (Checkpoint memory) {
        return _checkpoints[index];
    }

    function _setPublisherThreshold(uint256 publisherThreshold_) private {
        if (publisherThreshold_ == 0) revert BadPublisherThreshold();
        publisherThreshold = publisherThreshold_;
        emit PublisherThresholdSet(publisherThreshold_);
    }

    function _setSigners(address[] memory signers_, uint256 threshold_) private {
        if (threshold_ == 0 || threshold_ > signers_.length || signers_.length > MAX_SIGNERS) revert BadSigners();
        for (uint256 i = 0; i < _signers.length; i++) isSigner[_signers[i]] = false;
        for (uint256 i = 0; i < signers_.length; i++) {
            if (signers_[i] == address(0) || isSigner[signers_[i]]) revert BadSigners();
            isSigner[signers_[i]] = true;
        }
        _signers = signers_;
        threshold = threshold_;
        emit SignersSet(signers_, threshold_);
    }
}
