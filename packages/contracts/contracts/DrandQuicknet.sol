// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

import {BLS2} from "./vendor/bls-solidity/BLS2.sol";

/// @title drand quicknet beacon verification
/// @notice quicknet (League of Entropy): one BLS12-381 signature every 3 s, scheme bls-unchained-g1-rfc9380.
///         The signature for round r is a BLS signature on sha256(uint64 big-endian r) under the group public key
///         below; its sha256 is the round's randomness. Verification uses the EIP-2537 precompiles (Prague).
/// @dev Chain hash 52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971.
library DrandQuicknet {
    uint64 internal constant GENESIS_TIME = 1692803367;
    uint64 internal constant PERIOD = 3;
    string internal constant DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

    function publicKey() internal pure returns (BLS2.PointG2 memory) {
        return BLS2.PointG2(
            0x03cf0f2896adee7eb8b5f01fcad39122,
            0x12c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d106451,
            0x0d1fec758c921cc22b0e17e63aaf4bcb,
            0x5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a,
            0x01a714f2edb74119a2f2b0d5a7c75ba9,
            0x02d163700a61bc224ededd8e63aef7be1aaf8e93d7a9718b047ccddb3eb5d68b,
            0x0e5db2b6bfbb01c867749cadffca88b3,
            0x6c24f3012ba09fc4d3022c5c37dce0f977d3adb5d183c7477c442b1f04515273
        );
    }

    /// @notice True when `signature` (48-byte compressed G1) is quicknet's signature for `round`.
    function verify(uint64 round, bytes memory signature) internal view returns (bool) {
        if (signature.length != 48 || round == 0) return false;
        // G1 flags live in the top bits of byte 0: compressed (0x80) must be set,
        // infinity (0x40) must not be. The vendored BLS library reverts on either
        // malformation; map them to false so verify keeps its bool promise.
        uint8 flags = uint8(signature[0]);
        if (flags & 0x80 == 0 || flags & 0x40 != 0) return false;
        (bool callSuccess, bool pairingSuccess) = BLS2.verifySingle(
            BLS2.g1UnmarshalCompressed(signature),
            publicKey(),
            BLS2.hashToPoint(bytes(DST), abi.encodePacked(sha256(abi.encodePacked(round))))
        );
        return callSuccess && pairingSuccess;
    }

    /// @notice The first round published at or after `time` (unix seconds, not before genesis).
    function roundAt(uint64 time) internal pure returns (uint64) {
        if (time <= GENESIS_TIME) return 1;
        return (time - GENESIS_TIME + PERIOD - 1) / PERIOD + 1;
    }

    /// @notice When `round` is published.
    function roundTime(uint64 round) internal pure returns (uint64) {
        return GENESIS_TIME + (round - 1) * PERIOD;
    }
}
