// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {DrandQuicknet} from "./DrandQuicknet.sol";
import {IDrandVerifier} from "./DrandVerifier.sol";

/// @title Ghostdrive storage escrow
/// @notice Pays a storage provider per epoch, and only for proofs that this contract verifies itself.
/// @dev A deal commits to a storage root: a Merkle tree over 1 KiB segments of the deal's ciphertext blocks
///      (packages/protocol/src/storageProof.ts). Each epoch the challenged segment indices come from a beacon: the
///      hash of the block that starts the epoch when BLOCK_SECONDS == 0 (dev chains), else the hash of the signature of
///      a drand quicknet round fixed for the epoch (no block hash), so neither the provider nor the sequencer can know
///      them in advance and the provider must hold the data.
///      Leaf = sha256(0x00 ‖ segment), node = sha256(0x01 ‖ left ‖ right), odd nodes are promoted.
contract StorageEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant SEGMENT_SIZE = 1024;
    /// @dev Challenges per epoch are chosen per deal. With c challenges, a provider that dropped a fraction f of the
    ///      segments passes one epoch with probability (1-f)^c: f = 10% passes 81% of epochs at c = 2, 3.4% at c = 32.
    uint8 public constant MIN_CHALLENGES = 2;
    uint8 public constant MAX_CHALLENGES = 64;
    uint8 public constant MAX_CONSECUTIVE_MISSES = 2;
    /// @dev blockhash() only reaches back 256 blocks, so a proof window cannot be longer (drand off).
    uint64 public constant MAX_EPOCH_BLOCKS = 256;
    /// @dev With drand on, epochs are measured in seconds; bounds one epoch to a month.
    uint64 public constant MAX_EPOCH_SECONDS = 30 days;
    /// @dev With drand on, a proof window must last long enough to fetch the round's signature from a relay.
    uint64 public constant MIN_DRAND_WINDOW_SECONDS = 30;
    /// @dev Bounds the deal length so epoch arithmetic can never overflow (about 1.5 years of 256-block epochs on Base).
    uint64 public constant MAX_EPOCHS = 100_000;

    /// @notice Nonzero turns the drand beacon on (Base, Base Sepolia); 0 turns it off (local dev chains).
    /// @dev With drand on, a deal's epochs are measured in SECONDS (`Deal.epochBlocks` holds seconds) from the
    ///      timestamp of the accepting block, and the challenge beacon of an epoch is sha256(drand signature) for one
    ///      fixed quicknet round: the first round published strictly more than one period after the epoch's start.
    ///      Nobody can know that round when the epoch opens, and the provider cannot pick a convenient one. The
    ///      signature is verified on-chain (EIP-2537), see DrandVerifier. Block numbers are not used at all in this
    ///      mode: block time varies per chain and per upgrade (Base Sepolia moved from 2 s to 0.2 s blocks), and
    ///      blockhash() reaches back only 256 blocks, which on a fast chain is under a minute. With drand off, epochs
    ///      are block counts and the beacon is the epoch's start block hash (dev chains only).
    ///      The value itself is not used in arithmetic; it is kept for deployments that record it.
    uint64 public immutable BLOCK_SECONDS;
    /// @notice Checks quicknet signatures (see DrandVerifier); unused when BLOCK_SECONDS == 0.
    IDrandVerifier public immutable DRAND;

    /// @notice The protocol fee on each proved epoch's payment (3.69%), sent to FEE_VAULT when it is set (suite v4).
    uint256 public constant FEE_BPS = 369;
    /// @notice Where the fee goes (FeeVault); zero: no fee (suites before v4).
    address public immutable FEE_VAULT;

    constructor(uint64 blockSeconds, IDrandVerifier drand, address feeVault) {
        if ((blockSeconds == 0) != (address(drand) == address(0))) revert BadParams();
        BLOCK_SECONDS = blockSeconds;
        DRAND = drand;
        FEE_VAULT = feeVault;
    }

    enum Status { Open, Active, Failed, Closed, Cancelled }

    struct Deal {
        address owner;
        address provider;
        IERC20 token;
        bytes32 root;
        uint64 segmentCount;
        uint64 epochs;
        uint64 epochBlocks;
        uint64 startBlock;
        uint128 pricePerEpoch;
        uint128 stake;
        uint64 settled;        // epochs settled so far, in order
        uint64 provenCount;
        uint8 consecutiveMisses;
        Status status;
        uint8 challenges;      // segments challenged per epoch, MIN_CHALLENGES..MAX_CHALLENGES
    }

    uint256 public dealCount;
    mapping(uint256 => Deal) public deals;
    mapping(uint256 => mapping(uint64 => bool)) public proven;
    /// @notice Timestamp of the block that accepted each deal; epoch e starts at startTime + e·epochBlocks·BLOCK_SECONDS.
    /// @dev Kept outside Deal so the public `deals` getter stays within the stack limit.
    mapping(uint256 => uint64) public dealStartTime;
    /// @notice Pull payments: what each account can withdraw, per token. Settlement and closing only credit these
    ///         balances, so a token that refuses a transfer to one party cannot stop them. The protocol fee that
    ///         `submitProof` sends to FEE_VAULT is pushed, but a refused fee transfer only credits the fee here:
    ///         it must not revert the proof (that would fail an honest provider's deal and take its stake).
    mapping(IERC20 => mapping(address => uint256)) public owed;
    /// @notice Deals a provider has accepted that are not yet Failed or Closed (read by ProviderRegistry).
    mapping(address => uint256) public openDeals;
    /// @notice When the provider's latest deal became Failed or Closed (read by ProviderRegistry).
    mapping(address => uint64) public lastDealEndedAt;

    event DealCreated(uint256 indexed id, address indexed owner, address indexed provider, bytes32 root, uint64 segmentCount);
    event DealAccepted(uint256 indexed id, uint64 startBlock);
    event EpochProven(uint256 indexed id, uint64 indexed epoch);
    event ProtocolFee(uint256 indexed id, uint64 indexed epoch, uint256 fee);
    event EpochMissed(uint256 indexed id, uint64 indexed epoch, uint8 consecutiveMisses);
    event DealFailed(uint256 indexed id, uint256 refundedToOwner);
    event DealClosed(uint256 indexed id, uint256 refundedToOwner, uint256 stakeReturned);
    event DealCancelled(uint256 indexed id);
    event Credited(address indexed token, address indexed account, uint256 amount);
    event Withdrawn(address indexed token, address indexed account, uint256 amount);

    error BadParams();
    error NotOwner();
    error NotProvider();
    error WrongStatus();
    error OutsideProofWindow();
    error AlreadyProven();
    error InvalidProof(uint8 challenge);
    error InvalidBeacon();
    error NotFinished();
    error BadTransfer();
    error NothingOwed();

    // ───────────────────────── deal lifecycle ─────────────────────────

    /// @notice Owner opens a deal and escrows `pricePerEpoch * epochs` of `token`.
    function createDeal(
        address provider,
        IERC20 token,
        bytes32 root,
        uint64 segmentCount,
        uint64 epochs,
        uint64 epochBlocks,
        uint128 pricePerEpoch,
        uint128 stake,
        uint8 challenges
    ) external nonReentrant returns (uint256 id) {
        if (provider == address(0) || segmentCount == 0 || epochs == 0 || epochs > MAX_EPOCHS) revert BadParams();
        if (BLOCK_SECONDS == 0) {
            if (epochBlocks < 2 || epochBlocks > MAX_EPOCH_BLOCKS) revert BadParams();
        } else {
            // seconds per epoch: long enough to fetch the round from a relay, at most a month
            if (epochBlocks < MIN_DRAND_WINDOW_SECONDS || epochBlocks > MAX_EPOCH_SECONDS) revert BadParams();
        }
        if (challenges < MIN_CHALLENGES || challenges > MAX_CHALLENGES) revert BadParams();
        id = ++dealCount;
        deals[id] = Deal({
            owner: msg.sender, provider: provider, token: token, root: root, segmentCount: segmentCount,
            epochs: epochs, epochBlocks: epochBlocks, startBlock: 0, pricePerEpoch: pricePerEpoch, stake: stake,
            settled: 0, provenCount: 0, consecutiveMisses: 0, status: Status.Open, challenges: challenges
        });
        _pull(token, msg.sender, uint256(pricePerEpoch) * epochs);
        emit DealCreated(id, msg.sender, provider, root, segmentCount);
    }

    /// @notice The named provider accepts and posts its stake; epoch 0 starts at this block.
    function acceptDeal(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Open) revert WrongStatus();
        if (msg.sender != d.provider) revert NotProvider();
        d.status = Status.Active;
        d.startBlock = uint64(block.number);
        dealStartTime[id] = uint64(block.timestamp);
        openDeals[msg.sender] += 1;
        if (d.stake > 0) _pull(d.token, msg.sender, d.stake);
        emit DealAccepted(id, d.startBlock);
    }

    /// @notice Owner may withdraw a deal no provider has accepted yet.
    function cancelDeal(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Open) revert WrongStatus();
        if (msg.sender != d.owner) revert NotOwner();
        d.status = Status.Cancelled;
        _credit(d.token, d.owner, uint256(d.pricePerEpoch) * d.epochs);
        emit DealCancelled(id);
    }

    /// @notice Start block of an epoch when drand is off (epochs in blocks). With drand on, see `windowOf`.
    function epochStart(uint256 id, uint64 epoch) public view returns (uint64) {
        Deal storage d = deals[id];
        return d.startBlock + epoch * d.epochBlocks;
    }

    /// @notice The proof window of an epoch: in seconds (byTime) with drand on, in blocks with it off. A proof is
    ///         accepted when the current time or block number is in (opensAfter, closesAt].
    function windowOf(uint256 id, uint64 epoch) public view returns (bool byTime, uint64 opensAfter, uint64 closesAt) {
        Deal storage d = deals[id];
        byTime = BLOCK_SECONDS != 0;
        uint64 origin = byTime ? dealStartTime[id] : d.startBlock;
        opensAfter = origin + epoch * d.epochBlocks;
        closesAt = opensAfter + d.epochBlocks;
    }

    function _now(bool byTime) private view returns (uint64) {
        return byTime ? uint64(block.timestamp) : uint64(block.number);
    }

    /// @notice The drand quicknet round whose signature the proof of `epoch` must carry; 0 when drand is off.
    /// @dev The first round published strictly more than one period after the epoch's start block, so the
    ///      sequencer cannot know it when it seals that block.
    function beaconRound(uint256 id, uint64 epoch) public view returns (uint64) {
        if (BLOCK_SECONDS == 0) return 0;
        Deal storage d = deals[id];
        return DrandQuicknet.roundAt(dealStartTime[id] + epoch * d.epochBlocks + DrandQuicknet.PERIOD + 1);
    }

    /// @notice The challenge beacon of an epoch: the drand signature's hash with drand on, else the epoch's start
    ///         block hash.
    function beaconOf(bytes32 blockHash, bytes calldata drandSignature) public pure returns (bytes32) {
        if (drandSignature.length == 0) return blockHash;
        return sha256(drandSignature);
    }

    // ───────────────────────── proofs ─────────────────────────

    /// @notice Provider proves possession for `epoch` and is paid for it.
    /// @param drandSignature quicknet signature for beaconRound(id, epoch) (48 bytes); empty when drand is off
    /// @param segments one 1 KiB segment per challenge (deal.challenges of them), in challenge order
    /// @param paths    Merkle sibling paths for those segments
    function submitProof(
        uint256 id, uint64 epoch, bytes calldata drandSignature, bytes[] calldata segments, bytes32[][] calldata paths
    ) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Active) revert WrongStatus();
        if (msg.sender != d.provider) revert NotProvider();
        if (epoch >= d.epochs) revert BadParams();
        if (proven[id][epoch]) revert AlreadyProven();
        (bool byTime, uint64 opensAfter, uint64 closesAt) = windowOf(id, epoch);
        uint64 current = _now(byTime);
        if (current <= opensAfter || current > closesAt) revert OutsideProofWindow();
        uint8 c = d.challenges;
        if (segments.length != c || paths.length != c) revert BadParams();

        if (BLOCK_SECONDS == 0) {
            if (drandSignature.length != 0) revert InvalidBeacon();
        } else if (!DRAND.verify(beaconRound(id, epoch), drandSignature)) {
            revert InvalidBeacon();
        }
        bytes32 beacon = beaconOf(byTime ? bytes32(0) : blockhash(opensAfter), drandSignature);
        for (uint8 j = 0; j < c; j++) {
            uint256 index = challengeIndex(beacon, id, epoch, j, d.segmentCount);
            if (!verifySegment(d.root, d.segmentCount, index, segments[j], paths[j])) revert InvalidProof(j);
        }

        proven[id][epoch] = true;
        d.provenCount += 1;
        emit EpochProven(id, epoch);
        uint256 fee = FEE_VAULT == address(0) ? 0 : (uint256(d.pricePerEpoch) * FEE_BPS) / 10_000;
        _credit(d.token, d.provider, uint256(d.pricePerEpoch) - fee);
        if (fee > 0) {
            emit ProtocolFee(id, epoch, fee);
            // A token that refuses the fee transfer (blacklist, hostile issuer) must not brick the proof:
            // credit the fee as owed instead, payable later through withdrawTo once transfers work again.
            try d.token.transfer(FEE_VAULT, fee) returns (bool ok) {
                if (!ok) _credit(d.token, FEE_VAULT, fee);
            } catch {
                _credit(d.token, FEE_VAULT, fee);
            }
        }
    }

    // ───────────────────────── settlement ─────────────────────────

    /// @notice Anyone may settle finished epochs, in order. Two consecutive misses fail the deal: the provider's
    ///         stake and every unpaid epoch go to the owner.
    /// @param maxEpochs bound on the work done in one call
    function settle(uint256 id, uint64 maxEpochs) public nonReentrant {
        _settle(id, maxEpochs);
    }

    function _settle(uint256 id, uint64 maxEpochs) internal {
        Deal storage d = deals[id];
        if (d.status != Status.Active) revert WrongStatus();
        uint64 done = 0;
        while (d.settled < d.epochs && done < maxEpochs) {
            uint64 e = d.settled;
            (bool byTime, , uint64 closesAt) = windowOf(id, e);
            if (_now(byTime) <= closesAt) break; // window still open
            if (proven[id][e]) {
                d.consecutiveMisses = 0;
            } else {
                d.consecutiveMisses += 1;
                emit EpochMissed(id, e, d.consecutiveMisses);
                if (d.consecutiveMisses >= MAX_CONSECUTIVE_MISSES) {
                    d.settled = e + 1;
                    _fail(id);
                    return;
                }
            }
            d.settled = e + 1;
            done += 1;
        }
    }

    function _fail(uint256 id) internal {
        Deal storage d = deals[id];
        d.status = Status.Failed;
        _ended(d.provider);
        uint256 refund = uint256(d.pricePerEpoch) * (d.epochs - d.provenCount) + d.stake;
        _credit(d.token, d.owner, refund);
        emit DealFailed(id, refund);
    }

    /// @notice After the last epoch's window: settle, refund unpaid epochs to the owner, return the stake.
    function closeDeal(uint256 id) external nonReentrant {
        Deal storage d = deals[id];
        if (d.status != Status.Active) revert WrongStatus();
        (bool byTime, , uint64 lastCloses) = windowOf(id, d.epochs - 1);
        if (_now(byTime) <= lastCloses) revert NotFinished();
        _settle(id, type(uint64).max);
        if (d.status != Status.Active) return; // failed during settlement; funds already moved
        d.status = Status.Closed;
        _ended(d.provider);
        uint256 refund = uint256(d.pricePerEpoch) * (d.epochs - d.provenCount);
        if (refund > 0) _credit(d.token, d.owner, refund);
        if (d.stake > 0) _credit(d.token, d.provider, d.stake);
        emit DealClosed(id, refund, d.stake);
    }

    // ───────────────────────── payments ─────────────────────────

    /// @notice Pays the caller everything this escrow owes it in `token`.
    function withdraw(IERC20 token) external nonReentrant {
        _withdraw(token, msg.sender);
    }

    /// @notice Pays `account` everything this escrow owes it in `token`. Anyone may call it: the money can only
    ///         go to the account it is owed to, and some recipients (the fee vault) cannot call `withdraw` themselves.
    function withdrawTo(IERC20 token, address account) external nonReentrant {
        _withdraw(token, account);
    }

    function _withdraw(IERC20 token, address account) private {
        uint256 amount = owed[token][account];
        if (amount == 0) revert NothingOwed();
        owed[token][account] = 0;
        emit Withdrawn(address(token), account, amount);
        token.safeTransfer(account, amount);
    }

    function _credit(IERC20 token, address account, uint256 amount) private {
        owed[token][account] += amount;
        emit Credited(address(token), account, amount);
    }

    /// @dev Takes exactly `amount` or reverts: fee-on-transfer and rebasing-down tokens are refused.
    function _pull(IERC20 token, address from, uint256 amount) private {
        if (amount == 0) return;
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(from, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert BadTransfer();
    }

    function _ended(address provider) private {
        openDeals[provider] -= 1;
        lastDealEndedAt[provider] = uint64(block.timestamp);
    }

    // ───────────────────────── verification (pure, mirrors storageProof.ts) ─────────────────────────

    function challengeIndex(bytes32 beacon, uint256 dealId, uint64 epoch, uint8 j, uint64 segmentCount) public pure returns (uint256) {
        return uint256(sha256(abi.encodePacked(beacon, dealId, epoch, j))) % segmentCount;
    }

    function verifySegment(bytes32 root, uint64 segmentCount, uint256 index, bytes calldata segment, bytes32[] calldata path)
        public
        pure
        returns (bool)
    {
        if (index >= segmentCount || segment.length != SEGMENT_SIZE) return false;
        bytes32 h = sha256(abi.encodePacked(bytes1(0x00), segment));
        uint256 i = index;
        uint256 width = segmentCount;
        uint256 k = 0;
        while (width > 1) {
            bool lastOdd = i == width - 1 && width % 2 == 1;
            if (!lastOdd) {
                if (k >= path.length) return false;
                bytes32 s = path[k++];
                h = i % 2 == 0 ? sha256(abi.encodePacked(bytes1(0x01), h, s)) : sha256(abi.encodePacked(bytes1(0x01), s, h));
            }
            i >>= 1;
            width = (width + 1) >> 1;
        }
        return k == path.length && h == root;
    }
}
