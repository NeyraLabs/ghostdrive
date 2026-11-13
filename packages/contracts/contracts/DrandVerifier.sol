// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {DrandQuicknet} from "./DrandQuicknet.sol";

/// @notice Verifies drand quicknet rounds. Deployed on its own so the BLS assembly (vendored, not annotated
///         memory-safe) stays out of contracts that rely on the optimizer moving variables to memory.
interface IDrandVerifier {
    function verify(uint64 round, bytes calldata signature) external view returns (bool);
}

contract DrandVerifier is IDrandVerifier {
    function verify(uint64 round, bytes calldata signature) external view returns (bool) {
        return DrandQuicknet.verify(round, signature);
    }
}
