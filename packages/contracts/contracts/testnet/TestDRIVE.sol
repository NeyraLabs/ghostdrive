// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";

/// @title Test DRIVE (testnets only)
/// @notice A fixed-supply stand-in for DRIVE so the whole
///         economy can be rehearsed on a testnet: 369,000,000 units, 18 decimals, minted once in the constructor to
///         the genesis distributor. No mint, no burn, no owner, no pause. It has no value and refuses to deploy on
///         Base mainnet or Ethereum mainnet.
/// @dev ERC20Votes on a timestamp clock (ERC-6372 "mode=timestamp"), which DriveGovernor needs on an L2 where
///      block numbers are not a good clock. Votes count only after an account delegates (to itself or another).
contract TestDRIVE is ERC20, ERC20Permit, ERC20Votes {
    uint256 public constant SUPPLY = 369_000_000e18;
    string private constant NAME = "Test DRIVE (testnet only, no value)";

    error ZeroAddress();
    error NotATestnet();

    constructor(address genesis) ERC20(NAME, "tDRIVE") ERC20Permit(NAME) {
        // Itself as genesis would trap the whole supply: the token has no function that can move
        // its own balance, so nothing could ever be distributed.
        if (genesis == address(0) || genesis == address(this)) revert ZeroAddress();
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
        _mint(genesis, SUPPLY);
    }

    function clock() public view override returns (uint48) {
        return uint48(block.timestamp);
    }

    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        super._update(from, to, value);
    }

    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }
}
