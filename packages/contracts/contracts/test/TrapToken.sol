// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test-only attacker token: transfers to `blocked` revert once armed.
contract TrapToken is ERC20 {
    address public blocked;

    constructor() ERC20("Trap", "TRAP") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function arm(address who) external {
        blocked = who;
    }

    function _update(address from, address to, uint256 v) internal override {
        require(to != blocked || blocked == address(0), "trap");
        super._update(from, to, v);
    }
}
