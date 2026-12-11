// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title Test USDC (testnets only)
/// @notice A 6-decimal settlement token for rehearsing StorageEscrow deals on a testnet. Anyone may mint up to
///         FAUCET_LIMIT per call; it has no value and refuses to deploy on Base mainnet or Ethereum mainnet.
contract TestUSDC is ERC20 {
    uint256 public constant FAUCET_LIMIT = 10_000e6;

    event Fauceted(address indexed to, uint256 amount);

    error NotATestnet();
    error AboveFaucetLimit();
    error ZeroAmount();

    constructor() ERC20("Test USDC (testnet only, no value)", "tUSDC") {
        if (block.chainid == 1 || block.chainid == 8453) revert NotATestnet();
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function faucet(address to, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (amount > FAUCET_LIMIT) revert AboveFaucetLimit();
        _mint(to, amount);
        emit Fauceted(to, amount);
    }
}
