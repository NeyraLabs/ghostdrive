// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/// @notice Optional gate on who has a voice (mainnet: a unique-person attestation). Not set on testnet.
interface IVoiceGate {
    function canVoice(address account) external view returns (bool);
}

/// @notice A gate that can say whether `account` had a voice at a past moment (a stake checkpoint). The board asks it
///         at the moment a proposal opened, so a stake moved to a fresh wallet after that has no voice on it: one bond
///         rotated through new wallets votes once. Gates without it are asked about now.
interface IVoiceGateAt {
    function canVoiceAt(address account, uint256 timepoint) external view returns (bool);
}

/// @title Kernel board: the DAO's public proposals and voices
/// @notice Where the network decides what its collective intelligence holds as its root (the "kernel"). Anyone can
///         read everything; anyone with a voice can propose and vote, one account one voice (For, Against, Abstain),
///         and can change their voice while the vote is open.
///
///         Founding kernel: 369 proposals committed at deploy by one hash over their exact text (the texts ship with
///         clients and the repo; clients check the hash). They are ids 0..foundingCount-1, voted like any other, and
///         stay in the kernel unless the network strikes them (Against > For with at least `minVoices` Against).
///
///         Community proposals: stored here in full. A newcomer writes up to 256 characters; after 3 proposals that
///         stand (not hidden), up to 2,048 (a "protocol"). One proposal per `cooldown`. Adopted when the vote closes
///         with For > Against and at least `minVoices` For.
///
///         The steward can hide a proposal with a public reason and restore it; nobody can edit or delete words.
///         Governance (the DAO timelock) sets the timings, the steward and the voice gate within fixed bounds.
/// @dev Characters are counted as UTF-8 code points on-chain; control characters other than a newline in the body
///      are refused. Content screening for toxicity runs on every client before sending and again on reading.
contract KernelBoard {
    enum Choice { None, For, Against, Abstain }
    enum Status { Open, Kept, Struck, Adopted, NotAdopted, Hidden }

    struct Tally {
        uint32 forVotes;
        uint32 against;
        uint32 abstain;
    }

    struct Entry {
        address author;
        uint40 created;
        uint8 sphere;
        string title;
        string body;
    }

    struct View {
        uint256 id;
        address author;
        uint40 created;
        uint40 closes;
        uint8 sphere;
        bool founding;
        bool hidden;
        Status status;
        Tally tally;
        string title;
        string body;
        string hiddenReason;
    }

    uint8 public constant SPHERES = 9;
    uint256 public constant TITLE_MAX = 80;
    uint256 public constant FIRST_BODY_MAX = 256;
    uint256 public constant PROTOCOL_BODY_MAX = 2048;
    uint256 public constant PROTOCOL_AFTER = 3;
    uint256 public constant REASON_MAX = 140;

    /// @notice keccak256 of the canonical founding text (UTF-8 JSON of [{sphere, title, body}]).
    bytes32 public immutable kernelHash;
    uint256 public immutable foundingCount;
    uint40 public immutable foundedAt;
    uint40 public immutable foundingCloses;

    address public governance;
    address public steward;
    address public pendingSteward;
    IVoiceGate public voiceGate;
    /// @notice When the current voice gate was set: a stake checkpoint is read no earlier than this, so switching the
    ///         gate during an open vote does not take the voice from everyone who staked before the switch.
    uint40 public voiceGateSince;
    uint32 public votingPeriod;
    uint32 public cooldown;
    uint32 public minVoices;

    Entry[] private _entries;
    mapping(uint256 => Tally) private _tally;
    mapping(uint256 => mapping(address => Choice)) public choiceOf;
    mapping(uint256 => string) private _hiddenReason;
    mapping(uint256 => bool) public hidden;
    mapping(address => uint32) public standing;
    mapping(address => uint40) public lastProposal;
    mapping(uint256 => uint32) private _periodOf;

    event Founded(bytes32 indexed kernelHash, uint256 count, string uri);
    event Proposed(uint256 indexed id, address indexed author, uint8 indexed sphere, string title);
    event Voted(uint256 indexed id, address indexed voter, Choice choice, Choice previous);
    event Hidden(uint256 indexed id, address indexed steward, string reason);
    event Restored(uint256 indexed id, address indexed steward);
    event StewardProposed(address indexed next);
    event StewardSet(address indexed previous, address indexed next);
    event ParamsSet(uint32 votingPeriod, uint32 cooldown, uint32 minVoices, address voiceGate);

    error NotGovernance();
    error NotSteward();
    error NoVoice();
    error BadSphere();
    error BadText();
    error TooLong(uint256 max);
    error TooSoon(uint256 nextAt);
    error UnknownProposal();
    error Closed();
    error IsHidden();
    error NotHidden();
    error BadParams();
    error ZeroAddress();

    constructor(
        address governance_,
        address steward_,
        bytes32 kernelHash_,
        uint256 foundingCount_,
        uint32 foundingPeriod_,
        uint32 votingPeriod_,
        uint32 cooldown_,
        uint32 minVoices_,
        string memory uri_
    ) {
        if (governance_ == address(0) || steward_ == address(0)) revert ZeroAddress();
        if (foundingCount_ == 0 || foundingCount_ > 1000 || kernelHash_ == bytes32(0)) revert BadParams();
        if (foundingPeriod_ == 0) revert BadParams();
        _checkParams(votingPeriod_, cooldown_, minVoices_);
        governance = governance_;
        steward = steward_;
        kernelHash = kernelHash_;
        foundingCount = foundingCount_;
        foundedAt = uint40(block.timestamp);
        foundingCloses = uint40(block.timestamp) + foundingPeriod_;
        votingPeriod = votingPeriod_;
        cooldown = cooldown_;
        minVoices = minVoices_;
        emit Founded(kernelHash_, foundingCount_, uri_);
        emit StewardSet(address(0), steward_);
        emit ParamsSet(votingPeriod_, cooldown_, minVoices_, address(0));
    }

    // ── proposing and voting ─────────────────────────────────────────────────────────────────────────────────

    function propose(uint8 sphere, string calldata title, string calldata body) external returns (uint256 id) {
        _requireVoice(msg.sender);
        if (sphere >= SPHERES) revert BadSphere();
        uint256 next = uint256(lastProposal[msg.sender]) + cooldown;
        if (lastProposal[msg.sender] != 0 && block.timestamp < next) revert TooSoon(next);
        uint256 t = _chars(bytes(title), false);
        if (t == 0) revert BadText();
        if (t > TITLE_MAX) revert TooLong(TITLE_MAX);
        uint256 b = _chars(bytes(body), true);
        if (b == 0) revert BadText();
        uint256 max = bodyLimit(msg.sender);
        if (b > max) revert TooLong(max);

        id = foundingCount + _entries.length;
        _entries.push(Entry({author: msg.sender, created: uint40(block.timestamp), sphere: sphere, title: title, body: body}));
        _periodOf[id] = votingPeriod;
        lastProposal[msg.sender] = uint40(block.timestamp);
        standing[msg.sender] += 1;
        emit Proposed(id, msg.sender, sphere, title);
    }

    function vote(uint256 id, Choice choice) external {
        if (id >= count()) revert UnknownProposal();
        if (!hasVoiceOn(id, msg.sender)) revert NoVoice();
        if (hidden[id]) revert IsHidden();
        if (block.timestamp >= closesAt(id)) revert Closed();
        Choice previous = choiceOf[id][msg.sender];
        if (previous == choice) return;
        Tally storage t = _tally[id];
        if (previous == Choice.For) t.forVotes -= 1;
        else if (previous == Choice.Against) t.against -= 1;
        else if (previous == Choice.Abstain) t.abstain -= 1;
        if (choice == Choice.For) t.forVotes += 1;
        else if (choice == Choice.Against) t.against += 1;
        else if (choice == Choice.Abstain) t.abstain += 1;
        choiceOf[id][msg.sender] = choice;
        emit Voted(id, msg.sender, choice, previous);
    }

    // ── the steward: public, reasoned, reversible ──────────────────────────────────────────────────────────────

    function hide(uint256 id, string calldata reason) external {
        if (msg.sender != steward) revert NotSteward();
        if (id >= count()) revert UnknownProposal();
        if (hidden[id]) revert IsHidden();
        uint256 r = _chars(bytes(reason), false);
        if (r == 0) revert BadText();
        if (r > REASON_MAX) revert TooLong(REASON_MAX);
        hidden[id] = true;
        _hiddenReason[id] = reason;
        if (id >= foundingCount) standing[_entries[id - foundingCount].author] -= 1;
        emit Hidden(id, msg.sender, reason);
    }

    function restore(uint256 id) external {
        if (msg.sender != steward) revert NotSteward();
        if (!hidden[id]) revert NotHidden();
        hidden[id] = false;
        delete _hiddenReason[id];
        if (id >= foundingCount) standing[_entries[id - foundingCount].author] += 1;
        emit Restored(id, msg.sender);
    }

    /// @notice The steward hands over (two-step), or governance names one.
    function proposeSteward(address next) external {
        if (msg.sender != steward && msg.sender != governance) revert NotSteward();
        if (next == address(0)) revert ZeroAddress();
        pendingSteward = next;
        emit StewardProposed(next);
    }

    function acceptStewardship() external {
        if (msg.sender != pendingSteward) revert NotSteward();
        emit StewardSet(steward, msg.sender);
        steward = msg.sender;
        pendingSteward = address(0);
    }

    // ── governance ───────────────────────────────────────────────────────────────────────────────────────────

    function setParams(uint32 votingPeriod_, uint32 cooldown_, uint32 minVoices_, IVoiceGate gate) external {
        if (msg.sender != governance) revert NotGovernance();
        _checkParams(votingPeriod_, cooldown_, minVoices_);
        votingPeriod = votingPeriod_;
        cooldown = cooldown_;
        minVoices = minVoices_;
        if (address(gate) != address(voiceGate)) voiceGateSince = uint40(block.timestamp);
        voiceGate = gate;
        emit ParamsSet(votingPeriod_, cooldown_, minVoices_, address(gate));
    }

    // ── reading ──────────────────────────────────────────────────────────────────────────────────────────────

    function count() public view returns (uint256) {
        return foundingCount + _entries.length;
    }

    function communityCount() external view returns (uint256) {
        return _entries.length;
    }

    /// @notice 256 characters, or 2,048 after `PROTOCOL_AFTER` proposals that stand.
    function bodyLimit(address account) public view returns (uint256) {
        return standing[account] >= PROTOCOL_AFTER ? PROTOCOL_BODY_MAX : FIRST_BODY_MAX;
    }

    function nextProposalAt(address account) external view returns (uint256) {
        return lastProposal[account] == 0 ? 0 : uint256(lastProposal[account]) + cooldown;
    }

    function hasVoice(address account) public view returns (bool) {
        return address(voiceGate) == address(0) || voiceGate.canVoice(account);
    }

    /// @notice Whether `account` may vote on proposal `id`: a voice now and, where the gate keeps stake checkpoints, a
    ///         voice already one second before the proposal opened (so a stake moved after it opened does not count twice).
    function hasVoiceOn(uint256 id, address account) public view returns (bool) {
        if (address(voiceGate) == address(0)) return true;
        if (!voiceGate.canVoice(account)) return false;
        uint256 opened = id < foundingCount ? foundedAt : _entries[id - foundingCount].created;
        if (voiceGateSince > opened) opened = voiceGateSince;
        if (opened == 0) return true;
        try IVoiceGateAt(address(voiceGate)).canVoiceAt(account, opened - 1) returns (bool v) {
            return v;
        } catch {
            return true; // a gate without checkpoints (VoiceStake: its unlock delay outlasts any vote)
        }
    }

    /// @dev A community proposal's period is fixed when it is made, so a later change of `votingPeriod` cannot move it.
    function closesAt(uint256 id) public view returns (uint256) {
        if (id < foundingCount) return foundingCloses;
        if (id >= count()) revert UnknownProposal();
        return uint256(_entries[id - foundingCount].created) + _periodOf[id];
    }

    function tallyOf(uint256 id) external view returns (Tally memory) {
        return _tally[id];
    }

    function status(uint256 id) public view returns (Status) {
        if (id >= count()) revert UnknownProposal();
        if (hidden[id]) return Status.Hidden;
        if (block.timestamp < closesAt(id)) return Status.Open;
        Tally memory t = _tally[id];
        if (id < foundingCount) return (t.against > t.forVotes && t.against >= minVoices) ? Status.Struck : Status.Kept;
        return (t.forVotes > t.against && t.forVotes >= minVoices) ? Status.Adopted : Status.NotAdopted;
    }

    /// @notice In the kernel now: a founding proposal not struck, or an adopted community proposal.
    function inKernel(uint256 id) external view returns (bool) {
        Status s = status(id);
        return s == Status.Kept || s == Status.Adopted || (s == Status.Open && id < foundingCount);
    }

    function get(uint256 id) public view returns (View memory v) {
        if (id >= count()) revert UnknownProposal();
        v.id = id;
        v.founding = id < foundingCount;
        v.hidden = hidden[id];
        v.status = status(id);
        v.tally = _tally[id];
        v.closes = uint40(closesAt(id));
        v.hiddenReason = _hiddenReason[id];
        if (v.founding) {
            v.created = foundedAt;
        } else {
            Entry storage e = _entries[id - foundingCount];
            v.author = e.author;
            v.created = e.created;
            v.sphere = e.sphere;
            v.title = e.title;
            v.body = e.body;
        }
    }

    /// @notice Up to `limit` proposals from `start`; founding entries carry no text (it is in the committed file).
    function page(uint256 start, uint256 limit) external view returns (View[] memory list) {
        uint256 n = count();
        if (start >= n) return new View[](0);
        uint256 end = start + limit > n ? n : start + limit;
        list = new View[](end - start);
        for (uint256 i = start; i < end; i++) list[i - start] = get(i);
    }

    /// @notice Tallies of a range in one call (the founding kernel's 369 fit in one).
    function tallies(uint256 start, uint256 limit) external view returns (Tally[] memory list, bool[] memory hiddenList) {
        uint256 n = count();
        if (start >= n) return (new Tally[](0), new bool[](0));
        uint256 end = start + limit > n ? n : start + limit;
        list = new Tally[](end - start);
        hiddenList = new bool[](end - start);
        for (uint256 i = start; i < end; i++) {
            list[i - start] = _tally[i];
            hiddenList[i - start] = hidden[i];
        }
    }

    // ── internals ────────────────────────────────────────────────────────────────────────────────────────────

    function _requireVoice(address account) private view {
        if (!hasVoice(account)) revert NoVoice();
    }

    function _checkParams(uint32 votingPeriod_, uint32 cooldown_, uint32 minVoices_) private pure {
        if (votingPeriod_ < 10 minutes || votingPeriod_ > 90 days) revert BadParams();
        if (cooldown_ > 30 days) revert BadParams();
        if (minVoices_ == 0 || minVoices_ > 1_000_000) revert BadParams();
    }

    /// @dev UTF-8 code points; refuses control characters (a newline only where `multiline`) and any malformed
    ///      encoding. A string's calldata can carry bytes no client would encode (lone continuation bytes counted
    ///      as nothing before, so a body could hold far more bytes than its character limit, as invalid UTF-8).
    function _chars(bytes memory s, bool multiline) private pure returns (uint256 n) {
        uint256 i;
        while (i < s.length) {
            uint8 c = uint8(s[i]);
            uint256 cp;
            uint256 len;
            if (c < 0x80) { cp = c; len = 1; }
            else if (c >= 0xc2 && c <= 0xdf) { cp = c & 0x1f; len = 2; }
            else if (c >= 0xe0 && c <= 0xef) { cp = c & 0x0f; len = 3; }
            else if (c >= 0xf0 && c <= 0xf4) { cp = c & 0x07; len = 4; }
            else revert BadText();
            if (i + len > s.length) revert BadText();
            for (uint256 j = 1; j < len; j++) {
                uint8 cc = uint8(s[i + j]);
                if (cc & 0xc0 != 0x80) revert BadText();
                cp = (cp << 6) | (cc & 0x3f);
            }
            // overlong forms, UTF-16 surrogates and values past U+10FFFF are not valid UTF-8
            if ((len == 2 && cp < 0x80) || (len == 3 && cp < 0x800) || (len == 4 && cp < 0x10000)
                || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) revert BadText();
            if (cp < 0x20) {
                if (!(multiline && cp == 0x0a)) revert BadText();
            } else if (cp >= 0x7f && cp <= 0x9f) {
                revert BadText();
            }
            n++;
            i += len;
        }
    }
}
