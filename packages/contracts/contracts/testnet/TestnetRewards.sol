// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @title Testnet rewards (testnets only)
/// @notice Pays Test DRIVE for testnet levels and invites: the awarder publishes a Merkle root of cumulative
///         amounts per wallet (leaf = keccak256(bytes.concat(keccak256(abi.encode(account, cumulative)))), the same
///         leaf as MiningVault and packages/protocol/src/miningClaims.ts), and each wallet claims the difference
///         between its cumulative amount and what it already took. A new root only ever grows the totals, so a claim
///         against an older root is simply smaller. Test tokens, no value; it refuses to deploy on Base or Ethereum
///         mainnet. The owner (two-step transfer) names the awarder and can pause; nobody can withdraw the pool.
contract TestnetRewards is Ownable2Step, Pausable {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;
    address public awarder;
    bytes32 public root;
    /// @notice Sum of cumulative amounts the current root declares (for dashboards; not enforced on claims).
    uint256 public declaredTotal;
    mapping(address => uint256) public claimed;

    event AwarderSet(address indexed awarder);
    event RootSet(bytes32 indexed root, uint256 declaredTotal);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative);

    error NotATestnet();
    error ZeroAddress();
    error NotAwarder();
    error InvalidProof();
    error NothingToClaim();

    constructor(IERC20 token_, address owner_, address awarder_) Ownable(owner_) {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        if (address(token_) == address(0) || awarder_ == address(0)) revert ZeroAddress();
        // Itself in any role can never work and nobody can withdraw the pool: as token, claims would call
        // transfer() on itself; as awarder, only itself could setRoot; as owner, only itself could pause
        // or name a new awarder. Refuse all three (token is immutable; the others could never be rotated).
        if (address(token_) == address(this) || owner_ == address(this) || awarder_ == address(this)) {
            revert ZeroAddress();
        }
        token = token_;
        awarder = awarder_;
        emit AwarderSet(awarder_);
    }

    function setAwarder(address awarder_) external onlyOwner {
        if (awarder_ == address(0) || awarder_ == address(this)) revert ZeroAddress();
        awarder = awarder_;
        emit AwarderSet(awarder_);
    }

    function setRoot(bytes32 root_, uint256 declaredTotal_) external {
        if (msg.sender != awarder) revert NotAwarder();
        root = root_;
        declaredTotal = declaredTotal_;
        emit RootSet(root_, declaredTotal_);
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    /// @notice Pays `account` its cumulative amount minus what it already claimed. Anyone may send the claim; the
    ///         tokens always go to `account`.
    function claim(address account, uint256 cumulative, bytes32[] calldata proof) external whenNotPaused {
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, cumulative))));
        if (!MerkleProof.verifyCalldata(proof, root, leaf)) revert InvalidProof();
        uint256 already = claimed[account];
        if (cumulative <= already) revert NothingToClaim();
        uint256 amount = cumulative - already;
        claimed[account] = cumulative;
        token.safeTransfer(account, amount);
        emit Claimed(account, amount, cumulative);
    }
}
