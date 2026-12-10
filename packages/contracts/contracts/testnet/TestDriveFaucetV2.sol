// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title Test DRIVE faucet, gas paid by anyone (testnets only)
/// @notice The same faucet as TestDriveFaucet (`amount` Test DRIVE per wallet per `interval`, no owner, no withdraw,
///         refuses mainnets), plus `dripFor`: the wallet signs a typed claim and anyone submits it and pays the gas.
///         A new Ghostdrive wallet holds no ETH, so the relay on the network submits for it: one click in a client,
///         no detour to an ETH faucet. The tokens still go only to the wallet that signed, once per interval.
contract TestDriveFaucetV2 is EIP712 {
    using SafeERC20 for IERC20;

    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address to,uint256 nonce,uint256 deadline)");

    IERC20 public immutable token;
    uint256 public immutable amount;
    uint32 public immutable interval;
    mapping(address => uint64) public lastDrip;
    /// @notice Signed claims used by each wallet: a signature works once.
    mapping(address => uint256) public nonces;

    event Dripped(address indexed to, uint256 amount, address indexed by);

    error NotATestnet();
    error ZeroAddress();
    error BadParams();
    error TooSoon(uint64 nextAt);
    error Empty();
    error Expired();
    error BadSignature();

    constructor(IERC20 token_, uint256 amount_, uint32 interval_) EIP712("Ghostdrive Test DRIVE Faucet", "1") {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        if (address(token_) == address(0)) revert ZeroAddress();
        if (amount_ == 0 || interval_ == 0) revert BadParams();
        token = token_;
        amount = amount_;
        interval = interval_;
    }

    /// @notice The caller claims for itself and pays its own gas.
    function drip() external {
        _drip(msg.sender);
    }

    /// @notice Claims for `to` with its signature over Claim(to, nonces[to], deadline); the sender pays the gas.
    /// @dev SignatureChecker also accepts ERC-1271 smart-contract wallets.
    function dripFor(address to, uint256 deadline, bytes calldata sig) external {
        if (block.timestamp > deadline) revert Expired();
        uint256 nonce = nonces[to];
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, to, nonce, deadline)));
        if (to == address(0) || !SignatureChecker.isValidSignatureNow(to, digest, sig)) revert BadSignature();
        nonces[to] = nonce + 1;
        _drip(to);
    }

    function nextDripAt(address account) external view returns (uint256) {
        uint64 last = lastDrip[account];
        return last == 0 ? 0 : uint256(last) + interval;
    }

    /// @notice The EIP-712 domain separator, for wallets and the relay.
    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _drip(address to) private {
        uint64 last = lastDrip[to];
        if (last != 0 && block.timestamp < uint256(last) + interval) revert TooSoon(uint64(uint256(last) + interval));
        if (token.balanceOf(address(this)) < amount) revert Empty();
        lastDrip[to] = uint64(block.timestamp);
        token.safeTransfer(to, amount);
        emit Dripped(to, amount, msg.sender);
    }
}
