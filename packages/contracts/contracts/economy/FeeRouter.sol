// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice EIP-3009 (USDC): the payee pulls a payment the payer signed off-chain.
interface IERC3009 {
    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce,
        uint8 v, bytes32 r, bytes32 s
    ) external;
}

/// @title Protocol fee router
/// @notice Every payment for work in the network passes here: the seller gets 96.31%, the FeeVault 3.69%, in the
///         same transaction, to the wei (seller + fee = amount). Nothing stays here after a call, nothing is swapped.
///         Three rails:
///           - `pay`: the payer approved this router (DRIVE, USDC or any ERC-20);
///           - `payWithPermit`: an EIP-2612 permit in the same call (DRIVE has ERC20Permit);
///           - `settle`: an x402 payment in USDC by EIP-3009 `receiveWithAuthorization`; the authorization's nonce
///             commits to the seller and the reference (`orderNonce`), so a facilitator can relay it but never
///             redirect it.
/// @dev Immutable, no owner, no parameters: the fee is a constant and the vault is fixed at deploy.
contract FeeRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant FEE_BPS = 369;
    address public immutable feeVault;

    event Paid(address indexed token, address indexed payer, address indexed seller, uint256 amount, uint256 fee, bytes32 ref);

    error ZeroAddress();
    error SelfSeller();
    error ZeroAmount();
    error BadTransfer();

    constructor(address feeVault_) {
        if (feeVault_ == address(0)) revert ZeroAddress();
        feeVault = feeVault_;
    }

    /// @notice The fee on `amount` (rounded down; the seller gets the rest).
    function feeOf(uint256 amount) public pure returns (uint256) {
        return (amount * FEE_BPS) / 10_000;
    }

    /// @notice The EIP-3009 nonce a payer signs so that `settle` can only pay `seller` for `ref`.
    function orderNonce(address seller, bytes32 ref, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(seller, ref, salt));
    }

    function pay(IERC20 token, address seller, uint256 amount, bytes32 ref) external nonReentrant {
        _pullAndSplit(token, msg.sender, seller, amount, ref);
    }

    /// @notice Pays with a permit signed by the caller (the payer) for this router.
    function payWithPermit(
        IERC20 token, address seller, uint256 amount, bytes32 ref, uint256 deadline, uint8 v, bytes32 r, bytes32 s
    ) external nonReentrant {
        // a permit already used (front-run) still leaves the allowance, so the payment goes through
        try IERC20Permit(address(token)).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        _pullAndSplit(token, msg.sender, seller, amount, ref);
    }

    /// @notice Settles an x402 payment: `from` signed an EIP-3009 authorization to this router with
    ///         nonce = orderNonce(seller, ref, salt). Anyone (the facilitator) may submit it.
    function settle(
        IERC20 token, address from, address seller, uint256 amount, bytes32 ref, bytes32 salt,
        uint256 validAfter, uint256 validBefore, uint8 v, bytes32 r, bytes32 s
    ) external nonReentrant {
        if (seller == address(0)) revert ZeroAddress();
        if (seller == address(this)) revert SelfSeller(); // the seller share would stay here, with no way out
        if (amount == 0) revert ZeroAmount();
        uint256 before = token.balanceOf(address(this));
        IERC3009(address(token)).receiveWithAuthorization(
            from, address(this), amount, validAfter, validBefore, orderNonce(seller, ref, salt), v, r, s
        );
        if (token.balanceOf(address(this)) - before != amount) revert BadTransfer();
        _split(token, from, seller, amount, ref);
    }

    function _pullAndSplit(IERC20 token, address payer, address seller, uint256 amount, bytes32 ref) private {
        if (seller == address(0)) revert ZeroAddress();
        if (seller == address(this)) revert SelfSeller(); // the seller share would stay here, with no way out
        if (amount == 0) revert ZeroAmount();
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(payer, address(this), amount);
        if (token.balanceOf(address(this)) - before != amount) revert BadTransfer(); // fee-on-transfer refused
        _split(token, payer, seller, amount, ref);
    }

    function _split(IERC20 token, address payer, address seller, uint256 amount, bytes32 ref) private {
        uint256 fee = feeOf(amount);
        token.safeTransfer(seller, amount - fee);
        if (fee > 0) token.safeTransfer(feeVault, fee);
        emit Paid(address(token), payer, seller, amount, fee, ref);
    }
}
