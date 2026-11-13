# Security policy

Ghostdrive is built so that nobody but the user can read the user's data: keys stay on the user's devices and nodes
only hold ciphertext. If you find a way around that, we want to know.

The contracts are different, and we say so plainly: they have roles. For example `packages/contracts/contracts/MiningVault.sol`
states in its own comments that no function moves tokens except `claim` and `claimNote` (each pays only what a
finalized root proves), that its admin (the DAO timelock) manages the committee and the guardian, and that the guardian
can pause and veto but never pay. Read each contract's header
comments for its roles.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on this repository.
Do not open a public issue for security problems.

Include what you found, how to reproduce it, and what an attacker could do with it. We aim to answer within 3 days
and to fix critical issues within 14 days. We credit reporters who want to be credited.

## In scope

- Encryption, key derivation, recovery phrase handling and the protocol formats (`packages/protocol`)
- Block verification and the peer-to-peer swarm (`packages/swarm`, `packages/node`)
- Storage proofs and contracts (`packages/contracts`)
- The node's model host and local API (`packages/node`), and the SDK (`packages/sdk`)
- Anything that leaks user data off the device without the user's action

## Design notes

- Protocol: `docs/PROTOCOL-V3.md`
