// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity ^0.8.28;

/**
 * GhostNames: alias (the at-name) → Ghost ID, the person's address on the Ghostdrive network.
 *
 * A name is 3–32 characters of [a-z0-9_] starting with a letter. The first registration of a name wins; the
 * registering wallet owns it and may update the record hash (relay hints for senders), point it at another
 * Ghost ID (key rotation), transfer it, or release it (the last three after a delay, see below). Registration is free; the chain fee is the only cost.
 * Lookup in both directions: name → record and ghost id → name.
 *
 * Ownership of the Ghost ID: every registration and every re-point carries the identity's Ed25519
 * signature over (chain id, this contract, name, Ghost ID, owner wallet), domain-tagged `drive369/v3/signed/ghost-name`
 * (protocol `ghostNameMessage`). The EVM cannot verify Ed25519 cheaply, so the contract stores it and every reader
 * verifies it; a record without a valid signature is ignored. So that a squatter cannot lock a person out, a Ghost
 * ID is never "in use": the reverse lookup points at the latest registration for that ID, and readers that find an
 * invalid one fall back to the Registered and RecordSet events, both indexed by Ghost ID, newest first, taking the
 * first name that still points at the ID with its signature (`resolveHash`).
 *
 * Front-running: a registration is two steps. `commit` stores a hash of (chain, this contract, name,
 * Ghost ID, owner wallet, a random salt) and says nothing about the name; `register` reveals it at least
 * MIN_COMMIT_AGE later and at most MAX_COMMIT_AGE later, from the wallet the hash names. Someone who sees the reveal
 * in the mempool cannot copy it (the hash binds the owner wallet) and cannot race it (their own commit would be too
 * new). A commit is used once; an unused one expires and may be made again. Registration stays free: no deposit, so
 * nothing to refund.
 *
 * Look-alikes: a name is refused when its skeleton (`skeleton`) equals the skeleton of a name already registered:
 * `0`→`o`, `1`→`l`, `rn`→`m`, `vv`→`w`, `cl`→`d` (Unicode TR39 confusables within the allowed alphabet) and
 * underscores dropped, so `rnike`, `mi_ke` and `mike` are one name, and so are `m1ke` and `mlke`. The alphabet is ASCII only, so other
 * scripts (Cyrillic `а`, full-width letters) never reach the chain; a client maps them before it asks.
 *
 * Delayed changes: a wallet that is stolen must not take a name quickly or quietly. Transfer, re-point to another
 * Ghost ID and release are proposed, wait CHANGE_DELAY (seven days) and are then executed; until then the owner can
 * cancel. Updating the relay record under the same Ghost ID stays instant.
 *
 * Guardian: the owner may name a recovery wallet either in the registration itself (`registerWithGuardian`) or through
 * a proposal that waits GUARDIAN_DELAY (thirty days); there is no other way. The guardian can do three things: cancel
 * any pending change except a guardian change (it cannot veto its own replacement or removal), approve the owner's
 * pending change so it runs at once, and propose a recovery to a new owner that the owner can cancel and that runs
 * after thirty days. A transfer clears the guardian, so a new owner never inherits
 * the old owner's recovery key.
 *
 * Freezing: cancelling is not enough. With the owner wallet stolen, an honest guardian would have to cancel the thief's
 * proposals inside every seven-day window for ever and would lose the name the first time it missed one. So the
 * guardian can freeze the name: it drops the pending change of the owner wallet, and while the name is frozen the
 * owner wallet can change nothing (record, re-point, transfer, release) except propose a guardian change: that still
 * waits thirty days, and the guardian can neither cancel it nor freeze it away, or a compromised guardian could lock
 * the name for ever. The guardian's own recovery still works, after its thirty days and unless the owner cancels it;
 * a recovery leaves the new owner with an unfrozen name.
 *
 * Sequence number: `seqOf` counts the changes to a name (registration, record update, every executed change, a freeze
 * or unfreeze, a guardian named at registration is part of it) and is never reset, so a client that pinned a name can see that something changed.
 *
 * A name never expires: there is no renewal and nothing lapses with time.
 */
contract GhostNames {
    struct Record {
        bytes32 ghostId;     // Ed25519 public key of the identity (32 bytes)
        address owner;       // wallet that controls the name
        bytes32 recordHash;  // SHA-256 of the alias record (see protocol identity.ts); zero when unset
        uint64 updated;      // block timestamp of the last change
        string name;         // the name as registered
        bytes ghostSig;      // Ed25519 signature by the Ghost ID (64 bytes), verified by readers
    }

    mapping(bytes32 => Record) private records;   // keccak256(name) → record
    mapping(bytes32 => bytes32) private nameOfId;  // ghost id → keccak256(name)
    mapping(bytes32 => uint64) public commits;     // commitment → block timestamp it was made
    mapping(bytes32 => bytes32) private bySkeleton; // keccak256(skeleton) → keccak256(name) holding it

    /** Transfer, re-point and release wait this long, so the person can cancel what a thief proposed. */
    uint64 public constant CHANGE_DELAY = 7 days;
    /** Changing the guardian, and a recovery by the guardian, wait this long. */
    uint64 public constant GUARDIAN_DELAY = 30 days;

    enum Kind { None, Transfer, Repoint, Release, Guardian, Recovery }

    struct Pending {
        Kind kind;
        address by;          // who proposed: the owner, or the guardian for Recovery
        address to;          // Transfer and Recovery: the new owner; Guardian: the new guardian (zero removes it)
        bytes32 ghostId;     // Repoint
        bytes32 recordHash;  // Repoint
        bytes ghostSig;      // Repoint
        uint64 readyAt;      // block timestamp from which the proposer may execute
    }

    mapping(bytes32 => uint64) public seqOf;         // name hash → changes so far; 1 after the first registration, never reset
    mapping(bytes32 => address) public guardianOf;   // name hash → recovery wallet, zero when none
    mapping(bytes32 => bool) public frozen;          // name hash → the guardian has frozen the name
    mapping(bytes32 => Pending) private pendings;    // name hash → the one change waiting, kind None when there is none

    /** A reveal waits this long after its commit, so a commit made after seeing the reveal is always too new. */
    uint64 public constant MIN_COMMIT_AGE = 60;
    /** An unused commit expires after a day and may be made again. */
    uint64 public constant MAX_COMMIT_AGE = 1 days;

    event Registered(string name, bytes32 indexed ghostId, address indexed owner, bytes ghostSig);
    event RecordSet(bytes32 indexed nameHash, bytes32 indexed ghostId, bytes32 recordHash, bytes ghostSig);
    event Transferred(bytes32 indexed nameHash, address indexed from, address indexed to);
    event Released(bytes32 indexed nameHash);
    event Committed(bytes32 indexed commitment, address indexed by);
    event Proposed(bytes32 indexed nameHash, Kind kind, uint64 readyAt, address indexed by);
    event Cancelled(bytes32 indexed nameHash, address indexed by);
    event Executed(bytes32 indexed nameHash, Kind kind, address indexed by);
    event GuardianSet(bytes32 indexed nameHash, address indexed guardian);
    event Frozen(bytes32 indexed nameHash, bool on, address indexed by);

    error InvalidName();
    error NameTaken();
    error NotOwner();
    error ZeroId();
    error BadSignatureLength();
    error NoCommit();
    error CommitTooNew();
    error CommitExpired();
    error CommitPending();
    error LooksLikeTaken();
    error NeedsProposal();
    error ChangePending();
    error NoPending();
    error NotReady();
    error NotGuardian();
    error GuardianCannotCancel();
    error Stale();
    error NameFrozen();

    function nameHash(string calldata name) public pure returns (bytes32) {
        return keccak256(bytes(name));
    }

    /** Lowercase letters, digits and underscore; 3–32 bytes; first byte a letter. */
    function isValidName(string calldata name) public pure returns (bool) {
        bytes calldata b = bytes(name);
        if (b.length < 3 || b.length > 32) return false;
        if (b[0] < 0x61 || b[0] > 0x7a) return false;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            bool letter = c >= 0x61 && c <= 0x7a;
            bool digit = c >= 0x30 && c <= 0x39;
            if (!letter && !digit && c != 0x5f) return false;
        }
        return true;
    }

    /**
     * The name as it reads to an eye: confusable letter groups folded (TR39 within [a-z0-9_]) and underscores dropped.
     * Two names with one skeleton cannot both be registered.
     */
    function skeleton(string calldata name) public pure returns (bytes memory out) {
        bytes calldata b = bytes(name);
        // pass 1, one character at a time: 0 → o, 1 → l, underscores dropped (so `c1aude` and `r_n` fold like the rest)
        bytes memory one = new bytes(b.length);
        uint256 k = 0;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            if (c == 0x5f) continue;
            one[k++] = c == 0x30 ? bytes1(0x6f) : c == 0x31 ? bytes1(0x6c) : c;
        }
        // pass 2, letter pairs: rn → m, vv → w, cl → d
        out = new bytes(k);
        uint256 n = 0;
        for (uint256 i = 0; i < k; i++) {
            bytes1 c = one[i];
            bytes1 next = i + 1 < k ? one[i + 1] : bytes1(0);
            if (c == 0x72 && next == 0x6e) { out[n++] = 0x6d; i++; continue; }
            if (c == 0x76 && next == 0x76) { out[n++] = 0x77; i++; continue; }
            if (c == 0x63 && next == 0x6c) { out[n++] = 0x64; i++; continue; }
            out[n++] = c;
        }
        assembly { mstore(out, n) }
    }

    /** The registered name that looks like `name`, or "" (also "" for `name` itself). */
    function lookalikeOf(string calldata name) external view returns (string memory) {
        bytes32 holder = bySkeleton[keccak256(skeleton(name))];
        if (holder == bytes32(0) || holder == keccak256(bytes(name))) return "";
        return records[holder].name;
    }

    /** What `commit` takes: binds the name, the Ghost ID and the owner wallet to this chain and contract. */
    function commitment(string calldata name, bytes32 ghostId, address owner, bytes32 salt) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), keccak256(bytes(name)), ghostId, owner, salt));
    }

    /** Step one: a hash that hides the name. Reveal it with `register` after MIN_COMMIT_AGE. */
    function commit(bytes32 c) external {
        uint64 at = commits[c];
        if (at != 0 && block.timestamp <= at + MAX_COMMIT_AGE) revert CommitPending();
        commits[c] = uint64(block.timestamp);
        emit Committed(c, msg.sender);
    }

    /** Step two: the name, revealed from the wallet the commitment names, between MIN and MAX_COMMIT_AGE after it. */
    function register(string calldata name, bytes32 ghostId, bytes32 recordHash, bytes calldata ghostSig, bytes32 salt) external {
        _register(name, ghostId, recordHash, ghostSig, salt);
    }

    /**
     * `register`, and the recovery wallet named in the same transaction. This and a proposal that waits GUARDIAN_DELAY
     * are the only ways a name gets a guardian, so a wallet stolen later cannot install one quickly.
     */
    function registerWithGuardian(string calldata name, bytes32 ghostId, bytes32 recordHash, bytes calldata ghostSig, bytes32 salt, address guardian) external {
        bytes32 h = _register(name, ghostId, recordHash, ghostSig, salt);
        if (guardian == address(0) || guardian == msg.sender) revert NotGuardian();
        guardianOf[h] = guardian;
        emit GuardianSet(h, guardian);
    }

    function _register(string calldata name, bytes32 ghostId, bytes32 recordHash, bytes calldata ghostSig, bytes32 salt) private returns (bytes32 h) {
        if (!isValidName(name)) revert InvalidName();
        if (ghostId == bytes32(0)) revert ZeroId();
        if (ghostSig.length != 64) revert BadSignatureLength();
        bytes32 c = commitment(name, ghostId, msg.sender, salt);
        uint64 at = commits[c];
        if (at == 0) revert NoCommit();
        if (block.timestamp < at + MIN_COMMIT_AGE) revert CommitTooNew();
        if (block.timestamp > at + MAX_COMMIT_AGE) revert CommitExpired();
        delete commits[c];
        h = keccak256(bytes(name));
        if (records[h].owner != address(0)) revert NameTaken();
        bytes32 sk = keccak256(skeleton(name));
        if (bySkeleton[sk] != bytes32(0)) revert LooksLikeTaken();
        bySkeleton[sk] = h;
        records[h] = Record({ ghostId: ghostId, owner: msg.sender, recordHash: recordHash, updated: uint64(block.timestamp), name: name, ghostSig: ghostSig });
        nameOfId[ghostId] = h;
        seqOf[h] += 1;
        emit Registered(name, ghostId, msg.sender, ghostSig);
    }

    /**
     * Update the relay record under the same Ghost ID, at once (re-sign whenever the owner changes; pass the current
     * signature to keep it). Pointing the name at another Ghost ID needs `proposeRepoint`.
     */
    function setRecord(string calldata name, bytes32 ghostId, bytes32 recordHash, bytes calldata ghostSig) external {
        bytes32 h = keccak256(bytes(name));
        Record storage r = records[h];
        if (r.owner != msg.sender) revert NotOwner();
        if (frozen[h]) revert NameFrozen();
        if (ghostId == bytes32(0)) revert ZeroId();
        if (ghostSig.length != 64) revert BadSignatureLength();
        if (ghostId != r.ghostId) revert NeedsProposal();
        r.ghostSig = ghostSig;
        r.recordHash = recordHash;
        r.updated = uint64(block.timestamp);
        seqOf[h] += 1;
        emit RecordSet(h, ghostId, recordHash, ghostSig);
    }

    /** Propose pointing the name at another Ghost ID, with that ID's signature. Runs after CHANGE_DELAY. */
    function proposeRepoint(string calldata name, bytes32 ghostId, bytes32 recordHash, bytes calldata ghostSig) external {
        bytes32 h = keccak256(bytes(name));
        if (records[h].owner != msg.sender) revert NotOwner();
        if (frozen[h]) revert NameFrozen();
        if (ghostId == bytes32(0)) revert ZeroId();
        if (ghostSig.length != 64) revert BadSignatureLength();
        Pending storage p = _open(h);
        p.kind = Kind.Repoint;
        p.by = msg.sender;
        p.ghostId = ghostId;
        p.recordHash = recordHash;
        p.ghostSig = ghostSig;
        _ready(h, p, CHANGE_DELAY);
    }

    /** Propose handing the name to another wallet. Runs after CHANGE_DELAY; the new owner starts with no guardian. */
    function proposeTransfer(string calldata name, address to) external {
        bytes32 h = keccak256(bytes(name));
        if (records[h].owner != msg.sender) revert NotOwner();
        if (frozen[h]) revert NameFrozen();
        if (to == address(0)) revert NotOwner();
        Pending storage p = _open(h);
        p.kind = Kind.Transfer;
        p.by = msg.sender;
        p.to = to;
        _ready(h, p, CHANGE_DELAY);
    }

    /** Propose releasing the name. Runs after CHANGE_DELAY. */
    function proposeRelease(string calldata name) external {
        bytes32 h = keccak256(bytes(name));
        if (records[h].owner != msg.sender) revert NotOwner();
        if (frozen[h]) revert NameFrozen();
        Pending storage p = _open(h);
        p.kind = Kind.Release;
        p.by = msg.sender;
        _ready(h, p, CHANGE_DELAY);
    }

    /**
     * Name, change or remove the recovery wallet. Waits GUARDIAN_DELAY unless the current guardian approves it (it
     * may run any change of the owner at once); a name with no guardian can get one quicker only through
     * `registerWithGuardian`, in the registration itself. The owner may propose this while frozen: it is the escape
     * from a guardian that freezes the name and refuses to unfreeze it.
     */
    function proposeGuardian(string calldata name, address guardian) external {
        bytes32 h = keccak256(bytes(name));
        if (records[h].owner != msg.sender) revert NotOwner();
        Pending storage p = _open(h);
        p.kind = Kind.Guardian;
        p.by = msg.sender;
        p.to = guardian;
        _ready(h, p, GUARDIAN_DELAY);
    }

    /** The guardian proposes a new owner. Runs after GUARDIAN_DELAY unless the owner cancels it. */
    function proposeRecovery(string calldata name, address newOwner) external {
        bytes32 h = keccak256(bytes(name));
        if (guardianOf[h] == address(0) || guardianOf[h] != msg.sender) revert NotGuardian();
        if (newOwner == address(0)) revert NotOwner();
        Pending storage p = _open(h);
        p.kind = Kind.Recovery;
        p.by = msg.sender;
        p.to = newOwner;
        _ready(h, p, GUARDIAN_DELAY);
    }

    /**
     * The guardian freezes the name: the owner wallet's pending change is dropped (a pending recovery or guardian
     * change is not), and until `unfreeze` the owner wallet can change nothing but the guardian. Freezing a frozen
     * name does the same again.
     */
    function freeze(string calldata name) external {
        bytes32 h = keccak256(bytes(name));
        if (guardianOf[h] == address(0) || guardianOf[h] != msg.sender) revert NotGuardian();
        frozen[h] = true;
        Kind k = pendings[h].kind;
        if (k != Kind.None && k != Kind.Recovery && k != Kind.Guardian) {
            delete pendings[h];
            emit Cancelled(h, msg.sender);
        }
        seqOf[h] += 1;
        emit Frozen(h, true, msg.sender);
    }

    /** The guardian gives the owner wallet its abilities back. */
    function unfreeze(string calldata name) external {
        bytes32 h = keccak256(bytes(name));
        if (guardianOf[h] == address(0) || guardianOf[h] != msg.sender) revert NotGuardian();
        frozen[h] = false;
        seqOf[h] += 1;
        emit Frozen(h, false, msg.sender);
    }

    /**
     * The owner or the guardian drops the pending change: the owner can veto a recovery, the guardian anything the
     * owner's wallet proposed except a guardian change, which it cannot veto.
     */
    function cancel(string calldata name) external {
        bytes32 h = keccak256(bytes(name));
        if (records[h].owner != msg.sender && !(guardianOf[h] != address(0) && guardianOf[h] == msg.sender)) revert NotOwner();
        if (pendings[h].kind == Kind.None) revert NoPending();
        if (records[h].owner != msg.sender && pendings[h].kind == Kind.Guardian) revert GuardianCannotCancel();
        delete pendings[h];
        emit Cancelled(h, msg.sender);
    }

    /**
     * Run the pending change. The proposer waits for its time; a guardian may run the owner's change at once
     * (approval). A change whose proposer no longer holds the role is stale and never runs.
     */
    function execute(string calldata name) external {
        bytes32 h = keccak256(bytes(name));
        Pending memory p = pendings[h];
        if (p.kind == Kind.None) revert NoPending();
        if (p.kind != Kind.Recovery && p.kind != Kind.Guardian && frozen[h]) revert NameFrozen();
        Record storage r = records[h];
        address guardian = guardianOf[h];
        if (p.kind == Kind.Recovery) {
            if (guardian == address(0) || msg.sender != guardian) revert NotGuardian();
            if (p.by != guardian) revert Stale();
            if (block.timestamp < p.readyAt) revert NotReady();
        } else {
            if (p.by != r.owner) revert Stale();
            if (msg.sender == r.owner) {
                if (block.timestamp < p.readyAt) revert NotReady();
            } else if (guardian == address(0) || msg.sender != guardian) {
                revert NotOwner();
            }
        }
        delete pendings[h];
        if (p.kind == Kind.Transfer) {
            emit Transferred(h, r.owner, p.to);
            r.owner = p.to;
            r.updated = uint64(block.timestamp);
            if (guardian != address(0)) {
                delete guardianOf[h];
                emit GuardianSet(h, address(0));
            }
        } else if (p.kind == Kind.Repoint) {
            if (p.ghostId != r.ghostId) {
                if (nameOfId[r.ghostId] == h) delete nameOfId[r.ghostId];
                nameOfId[p.ghostId] = h;
                r.ghostId = p.ghostId;
            }
            r.ghostSig = p.ghostSig;
            r.recordHash = p.recordHash;
            r.updated = uint64(block.timestamp);
            emit RecordSet(h, p.ghostId, p.recordHash, p.ghostSig);
        } else if (p.kind == Kind.Release) {
            if (nameOfId[r.ghostId] == h) delete nameOfId[r.ghostId];
            delete bySkeleton[keccak256(skeleton(name))];
            delete records[h];
            if (guardian != address(0)) {
                delete guardianOf[h];
                emit GuardianSet(h, address(0));
            }
            delete frozen[h];
            emit Released(h);
        } else if (p.kind == Kind.Guardian) {
            guardianOf[h] = p.to;
            emit GuardianSet(h, p.to);
            if (p.to == address(0) && frozen[h]) {
                delete frozen[h];
                emit Frozen(h, false, msg.sender);
            }
        } else {
            emit Transferred(h, r.owner, p.to);
            r.owner = p.to;
            r.updated = uint64(block.timestamp);
            if (frozen[h]) {
                delete frozen[h];
                emit Frozen(h, false, msg.sender);
            }
        }
        seqOf[h] += 1;
        emit Executed(h, p.kind, msg.sender);
    }

    /** The change waiting on a name, kind None when there is none. */
    function pendingOf(bytes32 h) external view returns (Pending memory) {
        return pendings[h];
    }

    /** Shared by the proposals: one change at a time. */
    function _open(bytes32 h) private view returns (Pending storage p) {
        p = pendings[h];
        if (p.kind != Kind.None) revert ChangePending();
    }

    function _ready(bytes32 h, Pending storage p, uint64 delay) private {
        p.readyAt = uint64(block.timestamp) + delay;
        emit Proposed(h, p.kind, p.readyAt, msg.sender);
    }

    function resolve(string calldata name) external view returns (Record memory) {
        return records[keccak256(bytes(name))];
    }

    /** The record behind a name hash (the RecordSet event carries only the hash). */
    function resolveHash(bytes32 h) external view returns (Record memory) {
        return records[h];
    }

    function nameOf(bytes32 ghostId) external view returns (string memory) {
        return records[nameOfId[ghostId]].name;
    }

    /** Free to register: valid, not taken, and not a look-alike of a registered name. */
    function available(string calldata name) external view returns (bool) {
        return isValidName(name) && records[keccak256(bytes(name))].owner == address(0) && bySkeleton[keccak256(skeleton(name))] == bytes32(0);
    }
}
