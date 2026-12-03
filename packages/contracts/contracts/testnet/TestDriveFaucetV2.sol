// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title Test DRIVE faucet, gas paid by anyone (testnets only)
/// @notice The same faucet as TestDriveFaucet (`amount` Test DRIVE per wallet per `interval`, no owner, no withdraw,
///         refuses mainnets), plus `dripFor`: the wallet signs a typed claim and anyone submits it and pays the gas.
///         A new Ghostdrive wallet holds no ETH, so the relay on the network submits for it: one click in a client,
///         no detour to an ETH faucet. The tokens still go only to the wallet that signed, once per interval.
/// @dev The claim is `Claim(to, chain, nonce, deadline)` and the EIP-712 domain is name, version and this contract
///      only — no chainId. That is the shape the deployed faucet verifies (DRIVE 369 testnet, chain 6290369): the
///      claim names its chain, and `dripFor` refuses a claim made for another one, so a signature cannot be replayed
///      across testnets even though the domain does not separate them. The domain separator is computed once, here,
///      and `domainSeparator()` lets a client check it before signing.
contract TestDriveFaucetV2 {
    using SafeERC20 for IERC20;

    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address to,uint256 chain,uint256 nonce,uint256 deadline)");
    bytes32 private constant DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,address verifyingContract)");

    IERC20 public immutable token;
    uint256 public immutable amount;
    uint32 public immutable interval;
    bytes32 private immutable DOMAIN_SEPARATOR;
    mapping(address => uint64) public lastDrip;
    /// @notice Signed claims used by each wallet: a signature works once.
    mapping(address => uint256) public nonces;

    event Dripped(address indexed to, uint256 amount, address indexed by);

    error NotATestnet();
    error ZeroAddress();
    error TooSoon(uint64 nextAt);
    error Empty();
    error Expired();
    error BadSignature();
    error WrongChain();

    constructor(IERC20 token_, uint256 amount_, uint32 interval_) {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        if (address(token_) == address(0)) revert ZeroAddress();
        token = token_;
        amount = amount_;
        interval = interval_;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes("Ghostdrive Test DRIVE Faucet")), keccak256(bytes("1")), address(this))
        );
    }

    /// @notice The caller claims for itself and pays its own gas.
    function drip() external {
        _drip(msg.sender);
    }

    /// @notice Claims for `to` with its signature over Claim(to, chain, nonces[to], deadline); the sender pays the gas.
    /// @dev SignatureChecker also accepts ERC-1271 smart-contract wallets.
    function dripFor(address to, uint256 chain, uint256 deadline, bytes calldata sig) external {
        if (chain != block.chainid) revert WrongChain();
        if (block.timestamp > deadline) revert Expired();
        uint256 nonce = nonces[to];
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, keccak256(abi.encode(CLAIM_TYPEHASH, to, chain, nonce, deadline))));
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
        return DOMAIN_SEPARATOR;
    }

    /// @notice ERC-5267: the domain fields this contract uses (name, version, verifyingContract — no chainId).
    function eip712Domain()
        external
        view
        returns (bytes1 fields, string memory name, string memory version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] memory extensions)
    {
        return (bytes1(0x0b), "Ghostdrive Test DRIVE Faucet", "1", 0, address(this), bytes32(0), new uint256[](0));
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
