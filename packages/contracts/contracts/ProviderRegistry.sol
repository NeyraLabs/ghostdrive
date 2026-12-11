// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @dev The part of StorageEscrow the registry reads: the public `deals` getter and each provider's open deals.
interface IStorageEscrowDeals {
    function deals(uint256 id) external view returns (
        address owner, address provider, address token, bytes32 root, uint64 segmentCount, uint64 epochs,
        uint64 epochBlocks, uint64 startBlock, uint128 pricePerEpoch, uint128 stake, uint64 settled,
        uint64 provenCount, uint8 consecutiveMisses, uint8 status, uint8 challenges
    );
    function openDeals(address provider) external view returns (uint256);
    function lastDealEndedAt(address provider) external view returns (uint64);
}

/// @title Ghostdrive provider registry
/// @notice Where storage providers list themselves so data owners can find them and open StorageEscrow deals.
/// @dev A listing costs a bond of at least MIN_STAKE, which makes thousands of fake listings expensive (Sybil).
///      Leaving takes UNBONDING_SECONDS, so a provider cannot list, take deals and pull its bond the same day.
///      Reputation is not stored here: clients compute it from StorageEscrow events (proven epochs, failed deals),
///      which this registry cannot be made to lie about. Per-deal stakes stay in StorageEscrow.
///      Slashing: every deal a provider fails in ESCROW (two missed epochs) costs SLASH_BPS of its bond, capped at
///      the deal's escrowed value, once per deal and only for deals in TOKEN that started after it registered (a
///      deal in another token could be a token built to make the provider fail). Anyone may trigger it; the slashed
///      amount is burnt (SLASH_SINK) less a BOUNTY_BPS share for the caller. A bond below MIN_STAKE drops off
///      the listing until it is topped up. The bond comes back only after the exit's unbonding period AND after
///      UNBONDING_SECONDS have passed since the provider's last deal ended, with no deal still open, so a failed
///      deal can always be slashed.
contract ProviderRegistry is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_ENDPOINT_BYTES = 256;
    uint8 private constant STATUS_FAILED = 2; // StorageEscrow.Status.Failed
    /// @notice Share of a slash paid to whoever triggers it, in basis points.
    uint16 public constant BOUNTY_BPS = 1000;
    /// @notice Where a slashed bond goes, less the caller's bounty: burnt, never to the deal's owner. Anyone (the provider
    ///         itself, or its second wallet) can own a deal, and the escrow already refunds the owner's deposit, so paying
    ///         the owner let a provider fail deals it opened for itself and take its bond back without unbonding.
    address public constant SLASH_SINK = 0x000000000000000000000000000000000000dEaD;

    struct Provider {
        string endpoint;          // libp2p multiaddr ending in /p2p/<peer id>
        uint128 stake;
        uint128 pricePerGiBEpoch; // in `token` units, per GiB stored per escrow epoch
        uint32 capacityGiB;
        bytes2 region;            // ISO 3166-1 alpha-2, e.g. "DE"; "ZZ" when unstated
        uint64 registeredAt;
        uint64 exitAt;            // 0 while listed; set by requestExit
    }

    IERC20 public immutable TOKEN;
    uint128 public immutable MIN_STAKE;
    uint64 public immutable UNBONDING_SECONDS;
    IStorageEscrowDeals public immutable ESCROW;
    /// @notice Share of the bond lost per failed deal, in basis points (1–10000).
    uint16 public immutable SLASH_BPS;

    mapping(address => Provider) private providers;
    /// @notice Block of the current registration: deals that started earlier are not slashable.
    mapping(address => uint64) public registeredBlock;
    mapping(uint256 => bool) public slashedDeal;
    address[] private listed;
    mapping(address => uint256) private listedIndex; // index + 1; 0 = not in `listed`

    event Registered(address indexed provider, string endpoint, uint128 stake);
    event Updated(address indexed provider, string endpoint, uint128 pricePerGiBEpoch, uint32 capacityGiB, bytes2 region);
    event StakeAdded(address indexed provider, uint128 amount, uint128 total);
    event ExitRequested(address indexed provider, uint64 exitAt);
    event Withdrawn(address indexed provider, uint128 stake);
    event Slashed(address indexed provider, uint256 indexed dealId, uint128 amount, address indexed caller, uint128 bounty);

    error BadParams();
    error AlreadyRegistered();
    error NotRegistered();
    error Exiting();
    error StillBonded(uint64 exitAt);
    error NotSlashable();
    error DealsOpen(uint256 open);

    constructor(IERC20 token, uint128 minStake, uint64 unbondingSeconds, IStorageEscrowDeals escrow, uint16 slashBps) {
        if (address(token) == address(0) || minStake == 0 || address(escrow) == address(0)) revert BadParams();
        // Itself as token: register's transferFrom calls a contract with no ERC20 surface, so nobody can
        // list. Itself as escrow: withdraw/slash read deals from a contract without those getters, so a
        // posted bond could never be released. Both are immutable, so refuse them at deploy.
        if (address(token) == address(this) || address(escrow) == address(this)) revert BadParams();
        if (slashBps == 0 || slashBps > 10_000) revert BadParams();
        TOKEN = token;
        MIN_STAKE = minStake;
        UNBONDING_SECONDS = unbondingSeconds;
        ESCROW = escrow;
        SLASH_BPS = slashBps;
    }

    function _checkListing(string calldata endpoint, uint32 capacityGiB) private pure {
        uint256 n = bytes(endpoint).length;
        if (n == 0 || n > MAX_ENDPOINT_BYTES || capacityGiB == 0) revert BadParams();
    }

    /// @notice List the caller as a provider, bonding `stake` (≥ MIN_STAKE) of TOKEN.
    function register(string calldata endpoint, uint128 pricePerGiBEpoch, uint32 capacityGiB, bytes2 region, uint128 stake)
        external
        nonReentrant
    {
        if (providers[msg.sender].registeredAt != 0) revert AlreadyRegistered();
        _checkListing(endpoint, capacityGiB);
        if (stake < MIN_STAKE) revert BadParams();
        providers[msg.sender] = Provider({
            endpoint: endpoint, stake: stake, pricePerGiBEpoch: pricePerGiBEpoch, capacityGiB: capacityGiB,
            region: region, registeredAt: uint64(block.timestamp), exitAt: 0
        });
        registeredBlock[msg.sender] = uint64(block.number);
        _list(msg.sender);
        emit Registered(msg.sender, endpoint, stake);
        TOKEN.safeTransferFrom(msg.sender, address(this), stake);
    }

    /// @notice Change the listing (address, price, capacity, region). Not allowed while exiting.
    function update(string calldata endpoint, uint128 pricePerGiBEpoch, uint32 capacityGiB, bytes2 region) external {
        Provider storage p = providers[msg.sender];
        if (p.registeredAt == 0) revert NotRegistered();
        if (p.exitAt != 0) revert Exiting();
        _checkListing(endpoint, capacityGiB);
        p.endpoint = endpoint;
        p.pricePerGiBEpoch = pricePerGiBEpoch;
        p.capacityGiB = capacityGiB;
        p.region = region;
        emit Updated(msg.sender, endpoint, pricePerGiBEpoch, capacityGiB, region);
    }

    function addStake(uint128 amount) external nonReentrant {
        Provider storage p = providers[msg.sender];
        if (p.registeredAt == 0) revert NotRegistered();
        if (p.exitAt != 0) revert Exiting();
        if (amount == 0) revert BadParams();
        p.stake += amount;
        if (p.stake >= MIN_STAKE) _list(msg.sender); // back on the listing after a slash
        emit StakeAdded(msg.sender, amount, p.stake);
        TOKEN.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Leave the registry: the listing disappears now, the bond is released after UNBONDING_SECONDS.
    function requestExit() external {
        Provider storage p = providers[msg.sender];
        if (p.registeredAt == 0) revert NotRegistered();
        if (p.exitAt != 0) revert Exiting();
        p.exitAt = uint64(block.timestamp) + UNBONDING_SECONDS;
        _unlist(msg.sender);
        emit ExitRequested(msg.sender, p.exitAt);
    }

    function withdraw() external nonReentrant {
        Provider storage p = providers[msg.sender];
        if (p.registeredAt == 0) revert NotRegistered();
        if (p.exitAt == 0 || block.timestamp < p.exitAt) revert StillBonded(p.exitAt);
        uint256 open = ESCROW.openDeals(msg.sender);
        if (open != 0) revert DealsOpen(open);
        uint64 releaseAt = ESCROW.lastDealEndedAt(msg.sender) + UNBONDING_SECONDS;
        if (block.timestamp < releaseAt) revert StillBonded(releaseAt);
        uint128 stake = p.stake;
        delete providers[msg.sender];
        delete registeredBlock[msg.sender];
        emit Withdrawn(msg.sender, stake);
        TOKEN.safeTransfer(msg.sender, stake);
    }

    /// @notice Slash `provider` for failing deal `dealId` in ESCROW. Callable by anyone, once per deal.
    function slash(address provider, uint256 dealId) external nonReentrant {
        Provider storage p = providers[provider];
        if (p.registeredAt == 0 || slashedDeal[dealId]) revert NotSlashable();
        (, address dealProvider, address dealToken,,, uint64 epochs,, uint64 startBlock, uint128 price,,,,,
            uint8 status,) = ESCROW.deals(dealId);
        if (dealProvider != provider || status != STATUS_FAILED || startBlock < registeredBlock[provider]) revert NotSlashable();
        if (dealToken != address(TOKEN)) revert NotSlashable();
        uint256 cap = uint256(price) * epochs; // what the owner put at risk in this deal
        uint256 share = (uint256(p.stake) * SLASH_BPS) / 10_000;
        if (share == 0 && p.stake > 0) share = 1;
        uint128 amount = uint128(share < cap ? share : cap);
        if (amount == 0) revert NotSlashable();
        slashedDeal[dealId] = true;
        p.stake -= amount;
        if (p.stake < MIN_STAKE) _unlist(provider);
        uint128 bounty = uint128((uint256(amount) * BOUNTY_BPS) / 10_000);
        emit Slashed(provider, dealId, amount, msg.sender, bounty);
        if (bounty > 0) TOKEN.safeTransfer(msg.sender, bounty);
        if (amount > bounty) TOKEN.safeTransfer(SLASH_SINK, amount - bounty);
    }

    function _list(address who) private {
        if (listedIndex[who] != 0 || providers[who].exitAt != 0) return;
        listed.push(who);
        listedIndex[who] = listed.length;
    }

    function _unlist(address who) private {
        uint256 idx = listedIndex[who];
        if (idx == 0) return;
        address last = listed[listed.length - 1];
        listed[idx - 1] = last;
        listedIndex[last] = idx;
        listed.pop();
        delete listedIndex[who];
    }

    // ───────────────────────── reads ─────────────────────────

    function listedCount() external view returns (uint256) {
        return listed.length;
    }

    function providerOf(address who) external view returns (Provider memory) {
        return providers[who];
    }

    /// @notice Listed providers in [offset, offset + limit), for paging through the registry.
    function listedPage(uint256 offset, uint256 limit) external view returns (address[] memory addrs, Provider[] memory info) {
        uint256 n = listed.length;
        uint256 end = offset + limit > n ? n : offset + limit;
        uint256 size = offset >= end ? 0 : end - offset;
        addrs = new address[](size);
        info = new Provider[](size);
        for (uint256 i = 0; i < size; i++) {
            addrs[i] = listed[offset + i];
            info[i] = providers[addrs[i]];
        }
    }
}
