// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @dev The part of StorageEscrow the vault uses.
interface IStorageEscrowForRepair {
    function createDeal(
        address provider, IERC20 token, bytes32 root, uint64 segmentCount, uint64 epochs, uint64 epochBlocks,
        uint128 pricePerEpoch, uint128 stake, uint8 challenges
    ) external returns (uint256 id);
    function cancelDeal(uint256 id) external;
    function withdraw(IERC20 token) external;
    function owed(IERC20 token, address account) external view returns (uint256);
    function deals(uint256 id) external view returns (
        address owner, address provider, IERC20 token, bytes32 root, uint64 segmentCount, uint64 epochs,
        uint64 epochBlocks, uint64 startBlock, uint128 pricePerEpoch, uint128 stake, uint64 settled, uint64 provenCount,
        uint8 consecutiveMisses, uint8 status, uint8 challenges
    );
}

/// @title Ghostdrive repair vault
/// @notice Keeps a pin repaired while its owner is away. The owner, while online, funds a budget for one pinned file
///         and names the delegates allowed to spend it (the file's providers, the owner's other devices, a friend's
///         node). A delegate can only open a replacement StorageEscrow deal for one of the file's own shards (each
///         shard root is committed in `rootsHash`), within the budget, under the owner's price and term caps, before
///         the budget expires, and one at a time per shard. The vault is the deal's owner on the escrow, so refunds
///         of failed, cancelled or closed repair deals come back here and into the same budget. Delegates never hold
///         the owner's wallet or the file's key: shards are ciphertext.
/// @dev Three states, kept apart on purpose:
///      - a host failed: a delegate (or the owner) opens a repair deal for that shard;
///      - the owner is unreachable but the budget is funded and unexpired: repairs go on, nothing is removed;
///      - the owner declared an exit (`exit`): no new repairs, the unspent budget goes back. Deals already open run to
///        their end; a surviving copy is never cancelled to keep "all or nothing".
contract RepairVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint8 public constant MAX_DELEGATES = 16;
    /// @dev StorageEscrow.Status
    uint8 private constant OPEN = 0;
    uint8 private constant ACTIVE = 1;
    uint8 private constant FAILED = 2;
    uint8 private constant CLOSED = 3;
    uint8 private constant CANCELLED = 4;

    IStorageEscrowForRepair public immutable ESCROW;

    struct Budget {
        address owner;
        IERC20 token;
        /// @dev Merkle root over the file's shards: leaf = sha256(0x02 ‖ tag ‖ uint32 index), node =
        ///      sha256(0x01 ‖ min ‖ max) (sorted pairs, odd nodes promoted). packages/protocol/src/repairTicket.ts.
        ///      tag = the shard's storage root; with unique replicas (every deal stores its own whitened copy under a
        ///      new root, protocol replicas.ts) tag = the shard's segment count, which whitening keeps.
        bytes32 rootsHash;
        uint64 expiresAt;
        uint64 maxEpochs;
        uint128 maxPricePerEpoch;
        uint128 balance;
        bool exited;
        /// @dev Unique replicas: a repair deal's root is a fresh whitened copy the vault cannot check on chain, so
        ///      the shard is bound by its index and size, and the budget and caps bound the rest.
        bool uniqueReplicas;
    }

    mapping(bytes32 => Budget) public budgets;
    mapping(bytes32 => mapping(address => bool)) public isDelegate;
    mapping(bytes32 => uint8) public delegateCount;
    /// @notice The latest repair deal of one shard (keyed by its leaf), so two delegates never pay twice for it.
    mapping(bytes32 => mapping(bytes32 => uint256)) public repairOf;
    mapping(uint256 => bytes32) public budgetOfDeal;
    mapping(uint256 => bool) public reclaimed;

    event BudgetOpened(bytes32 indexed id, address indexed owner, bytes32 setId, address token, uint256 amount, bytes32 rootsHash, uint64 expiresAt);
    event Funded(bytes32 indexed id, uint256 amount);
    event Extended(bytes32 indexed id, uint64 expiresAt);
    event DelegateSet(bytes32 indexed id, address indexed delegate, bool allowed);
    /// @param replicaNonce the whitened copy's nonce (zero without unique replicas): the owner and other delegates
    ///        derive its CIDs from it and adopt the repair instead of paying again.
    event RepairOpened(bytes32 indexed id, uint256 indexed dealId, address indexed provider, bytes32 root, uint32 index, address delegate, bytes16 replicaNonce);
    event Reclaimed(bytes32 indexed id, uint256 indexed dealId, uint256 amount);
    event Exited(bytes32 indexed id, uint256 refunded);
    event Withdrawn(bytes32 indexed id, uint256 amount);

    error BadParams();
    error NotOwner();
    error NotDelegate();
    error UnknownBudget();
    error BudgetExists();
    error Expired();
    error ExitedBudget();
    error NotInSet();
    error OverCap();
    error OverBudget();
    error RepairInFlight();
    error NotEnded();
    error AlreadyReclaimed();
    error NotRepairDeal();
    error StillOpen();
    error BadTransfer();

    constructor(IStorageEscrowForRepair escrow) {
        if (address(escrow) == address(0)) revert BadParams();
        ESCROW = escrow;
    }

    function budgetId(address owner, bytes32 setId) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, setId));
    }

    // ───────────────────────── the owner, while online ─────────────────────────

    /// @notice Funds a repair budget for one pinned file and names who may spend it.
    function open(
        bytes32 setId, IERC20 token, uint128 amount, bytes32 rootsHash, uint64 expiresAt, uint64 maxEpochs,
        uint128 maxPricePerEpoch, address[] calldata delegates, bool uniqueReplicas
    ) external nonReentrant returns (bytes32 id) {
        if (address(token) == address(0) || address(token) == address(this)) revert BadParams();
        if (rootsHash == bytes32(0) || maxEpochs == 0 || expiresAt <= block.timestamp) revert BadParams();
        if (delegates.length == 0 || delegates.length > MAX_DELEGATES) revert BadParams();
        id = budgetId(msg.sender, setId);
        if (budgets[id].owner != address(0)) revert BudgetExists();
        budgets[id] = Budget({
            owner: msg.sender, token: token, rootsHash: rootsHash, expiresAt: expiresAt, maxEpochs: maxEpochs,
            maxPricePerEpoch: maxPricePerEpoch, balance: amount, exited: false, uniqueReplicas: uniqueReplicas
        });
        for (uint256 i = 0; i < delegates.length; i++) _setDelegate(id, delegates[i], true);
        _pull(token, msg.sender, amount);
        emit BudgetOpened(id, msg.sender, setId, address(token), amount, rootsHash, expiresAt);
    }

    function fund(bytes32 id, uint128 amount) external nonReentrant {
        Budget storage b = _owned(id);
        if (b.exited) revert ExitedBudget();
        b.balance += amount;
        _pull(b.token, msg.sender, amount);
        emit Funded(id, amount);
    }

    /// @notice Renewing a pin renews its repairs.
    function extend(bytes32 id, uint64 expiresAt) external {
        Budget storage b = _owned(id);
        if (b.exited || expiresAt <= b.expiresAt) revert BadParams();
        b.expiresAt = expiresAt;
        emit Extended(id, expiresAt);
    }

    function setDelegate(bytes32 id, address delegate, bool allowed) external {
        _owned(id);
        _setDelegate(id, delegate, allowed);
    }

    /// @notice A declared exit: no repair is opened any more, and the unspent budget goes back to the owner. Repair
    ///         deals already open run to their end (their refunds can still be reclaimed and withdrawn).
    function exit(bytes32 id) external nonReentrant {
        Budget storage b = _owned(id);
        if (b.exited) revert ExitedBudget();
        b.exited = true;
        uint256 refund = b.balance;
        b.balance = 0;
        emit Exited(id, refund);
        if (refund > 0) b.token.safeTransfer(b.owner, refund);
    }

    /// @notice After an exit or the budget's expiry, the owner takes back what is left (reclaimed refunds included).
    function withdraw(bytes32 id) external nonReentrant {
        Budget storage b = _owned(id);
        if (!b.exited && block.timestamp < b.expiresAt) revert StillOpen();
        uint256 amount = b.balance;
        b.balance = 0;
        emit Withdrawn(id, amount);
        if (amount > 0) b.token.safeTransfer(b.owner, amount);
    }

    // ───────────────────────── a delegate, while the owner is away ─────────────────────────

    /// @notice Opens a replacement deal for shard `index` (root `root`) of the budget's file, paid from the budget.
    /// @param proof sibling hashes from the shard's leaf up to `rootsHash`
    function repair(
        bytes32 id, bytes32 root, uint32 index, bytes32[] calldata proof, address provider, uint64 segmentCount,
        uint64 epochs, uint64 epochBlocks, uint128 pricePerEpoch, uint128 stake, uint8 challenges, bytes16 replicaNonce
    ) external nonReentrant returns (uint256 dealId) {
        Budget storage b = budgets[id];
        if (b.owner == address(0)) revert UnknownBudget();
        if (b.exited) revert ExitedBudget();
        if (block.timestamp >= b.expiresAt) revert Expired();
        if (!isDelegate[id][msg.sender] && msg.sender != b.owner) revert NotDelegate();
        bytes32 leaf = leafOf(b.uniqueReplicas ? bytes32(uint256(segmentCount)) : root, index);
        if (!verifyLeaf(b.rootsHash, leaf, proof)) revert NotInSet();
        if (epochs > b.maxEpochs || pricePerEpoch > b.maxPricePerEpoch) revert OverCap();
        uint256 prev = repairOf[id][leaf];
        if (prev != 0) {
            uint8 status = _status(prev);
            if (status == OPEN || status == ACTIVE) revert RepairInFlight();
        }
        uint256 cost = uint256(pricePerEpoch) * epochs;
        if (cost > b.balance) revert OverBudget();
        b.balance -= uint128(cost);
        b.token.forceApprove(address(ESCROW), cost);
        dealId = ESCROW.createDeal(provider, b.token, root, segmentCount, epochs, epochBlocks, pricePerEpoch, stake, challenges);
        repairOf[id][leaf] = dealId;
        budgetOfDeal[dealId] = id;
        emit RepairOpened(id, dealId, provider, root, index, msg.sender, replicaNonce);
    }

    /// @notice Withdraws a repair deal its provider has not accepted (it refused or never answered); the escrow
    ///         refunds the vault and the budget gets it back.
    function cancel(uint256 dealId) external nonReentrant {
        bytes32 id = budgetOfDeal[dealId];
        if (id == bytes32(0)) revert NotRepairDeal();
        Budget storage b = budgets[id];
        if (!isDelegate[id][msg.sender] && msg.sender != b.owner) revert NotDelegate();
        ESCROW.cancelDeal(dealId);
        _reclaim(dealId);
    }

    /// @notice Anyone may return an ended repair deal's refund to its budget: a cancelled deal's whole escrow, a
    ///         failed one's unpaid epochs and the provider's stake, a closed one's unpaid epochs.
    function reclaim(uint256 dealId) external nonReentrant {
        if (budgetOfDeal[dealId] == bytes32(0)) revert NotRepairDeal();
        _reclaim(dealId);
    }

    // ───────────────────────── views ─────────────────────────

    function leafOf(bytes32 tag, uint32 index) public pure returns (bytes32) {
        return sha256(abi.encodePacked(bytes1(0x02), tag, index));
    }

    function verifyLeaf(bytes32 rootsHash, bytes32 leaf, bytes32[] calldata proof) public pure returns (bool) {
        bytes32 h = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 s = proof[i];
            h = h < s ? sha256(abi.encodePacked(bytes1(0x01), h, s)) : sha256(abi.encodePacked(bytes1(0x01), s, h));
        }
        return h == rootsHash;
    }

    // ───────────────────────── internals ─────────────────────────

    function _owned(bytes32 id) private view returns (Budget storage b) {
        b = budgets[id];
        if (b.owner == address(0)) revert UnknownBudget();
        if (msg.sender != b.owner) revert NotOwner();
    }

    function _setDelegate(bytes32 id, address delegate, bool allowed) private {
        if (delegate == address(0)) revert BadParams();
        if (isDelegate[id][delegate] == allowed) return;
        if (allowed) {
            if (delegateCount[id] >= MAX_DELEGATES) revert BadParams();
            delegateCount[id] += 1;
        } else {
            delegateCount[id] -= 1;
        }
        isDelegate[id][delegate] = allowed;
        emit DelegateSet(id, delegate, allowed);
    }

    function _status(uint256 dealId) private view returns (uint8 status) {
        (, , , , , , , , , , , , , status, ) = ESCROW.deals(dealId);
    }

    /// @dev The refund mirrors StorageEscrow: what it credited the vault (the deal's owner) when the deal ended.
    function _reclaim(uint256 dealId) private {
        if (reclaimed[dealId]) revert AlreadyReclaimed();
        (, , IERC20 token, , , uint64 epochs, , , uint128 price, uint128 stake, , uint64 proven, , uint8 status, ) = ESCROW.deals(dealId);
        uint256 amount;
        if (status == CANCELLED) amount = uint256(price) * epochs;
        else if (status == FAILED) amount = uint256(price) * (epochs - proven) + stake;
        else if (status == CLOSED) amount = uint256(price) * (epochs - proven);
        else revert NotEnded();
        reclaimed[dealId] = true;
        bytes32 id = budgetOfDeal[dealId];
        budgets[id].balance += uint128(amount);
        if (ESCROW.owed(token, address(this)) > 0) ESCROW.withdraw(token);
        emit Reclaimed(id, dealId, amount);
    }

    /// @dev Takes exactly `amount` or reverts, like StorageEscrow.
    function _pull(IERC20 token, address from, uint256 amount) private {
        if (amount == 0) return;
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert BadTransfer();
    }
}
