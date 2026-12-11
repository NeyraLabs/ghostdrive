// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title DRIVE genesis allocation
/// @notice Moves the whole fixed supply into the segregated vaults of the genesis table in ONE transaction and is
///         inert afterwards. The table (labels and amounts) is fixed at construction and must sum to the supply
///         exactly; `distribute` only names the vault address for each row, once.
/// @dev Flow: deploy Genesis(table) → deploy the token with Genesis as the receiver of the whole supply → deploy the
///      vaults → `distribute(token, vaults)`. Nothing can be distributed twice, partially, to the zero address or
///      twice to the same vault, and the call fails unless Genesis holds exactly the whole supply of `token`.
contract Genesis {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_ROWS = 32;

    /// @notice The only account that may call `distribute`, once; cleared by it.
    address public distributor;
    /// @notice Sum of the table: the token's whole supply.
    uint256 public immutable total;
    bytes32[] private _labels;
    uint256[] private _amounts;
    /// @notice Set by `distribute`; afterwards the contract has no function that does anything.
    bool public done;
    IERC20 public token;

    event Allocated(uint256 indexed row, bytes32 indexed label, address indexed vault, uint256 amount);
    event Distributed(address indexed token, uint256 total);

    error BadTable();
    error NotDistributor();
    error AlreadyDone();
    error BadRecipients();
    error WrongBalance(uint256 balance, uint256 supply);

    /// @param distributor_ The account that calls `distribute` once. Named here, not taken from msg.sender, so a
    ///        CREATE2 factory (suite v5's vanity addresses) can deploy this contract.
    constructor(bytes32[] memory labels_, uint256[] memory amounts_, uint256 total_, address distributor_) {
        // The distributor is the only account that may call `distribute`, and this contract never calls
        // itself: naming itself would lock the whole supply here for good.
        if (distributor_ == address(0) || distributor_ == address(this)) revert BadRecipients();
        uint256 n = labels_.length;
        if (n == 0 || n > MAX_ROWS || n != amounts_.length) revert BadTable();
        uint256 sum;
        for (uint256 i = 0; i < n; i++) {
            if (amounts_[i] == 0 || labels_[i] == bytes32(0)) revert BadTable();
            sum += amounts_[i];
        }
        if (sum != total_) revert BadTable();
        total = total_;
        _labels = labels_;
        _amounts = amounts_;
        distributor = distributor_;
    }

    function rows() external view returns (bytes32[] memory labels, uint256[] memory amounts) {
        return (_labels, _amounts);
    }

    /// @notice Sends each row of the table to its vault. `vaults[i]` receives `amounts[i]`.
    function distribute(IERC20 token_, address[] calldata vaults) external {
        if (msg.sender != distributor) revert NotDistributor();
        if (done) revert AlreadyDone();
        uint256 n = _amounts.length;
        if (vaults.length != n) revert BadRecipients();
        for (uint256 i = 0; i < n; i++) {
            if (vaults[i] == address(0) || vaults[i] == address(this)) revert BadRecipients();
            for (uint256 j = 0; j < i; j++) if (vaults[j] == vaults[i]) revert BadRecipients();
        }
        uint256 balance = token_.balanceOf(address(this));
        uint256 supply = token_.totalSupply();
        if (balance != total || supply != total) revert WrongBalance(balance, supply);

        done = true;
        distributor = address(0);
        token = token_;
        for (uint256 i = 0; i < n; i++) {
            emit Allocated(i, _labels[i], vaults[i], _amounts[i]);
            token_.safeTransfer(vaults[i], _amounts[i]);
        }
        emit Distributed(address(token_), total);
    }
}
