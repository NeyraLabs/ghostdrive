// SPDX-License-Identifier: Apache-2.0 OR MIT
pragma solidity 0.8.28;

/// @dev Test only: one account has a voice.
contract VoiceGateMock {
    address public immutable allowed;

    constructor(address allowed_) {
        allowed = allowed_;
    }

    function canVoice(address account) external view returns (bool) {
        return account == allowed;
    }
}
