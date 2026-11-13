# Ghostdrive

**Private memory for people and their AI: encrypted on your device, stored by a peer-to-peer network that cannot
read it, verifiable by anyone.**

Files and notes are encrypted on the device before they go anywhere. The encrypted blocks are standard IPFS blocks,
so your own devices, your node, peers and paid storage providers can hold and verify them, and none of them can
read them.

This repository is the core: the protocol, the node, the swarm, the SDK, the contracts, and the documents that
explain how storage, encryption and the chain work, so that you can read the mechanism, run a node and build on the
SDK.

## What is in this repository

| Path | What it is |
|---|---|
| `packages/protocol` | `@ghostdrive/protocol`: encrypted, ciphertext-addressed, IPFS-interoperable content storage (protocol v3) |
| `packages/swarm` | `@ghostdrive/swarm`: libp2p block exchange and peer configs for browsers and servers |
| `packages/node` | `@ghostdrive/node`: the local node: peer-to-peer block exchange, encrypted file storage and a local HTTP API |
| `packages/sdk` | `@ghostdrive/sdk`: a person's node as memory for agents: remember, recall, files and sealed messages |
| `packages/contracts` | `@ghostdrive/contracts`: the on-chain storage market: escrow paid only for publicly verifiable storage proofs |
| `docs/` | The specifications and guides listed below ([index](docs/README.md)) |

## Run a node

Node.js 22.12 or newer on an even-numbered release (22, 24, 26; the `engines` field of `@ghostdrive/node` and its dependencies need it).

```sh
git clone https://github.com/NeyraLabs/ghostdrive && cd ghostdrive/packages
npm install && npm run build
npm link -w @ghostdrive/node          # puts `ghostdrive` on your PATH

ghostdrive init                       # new node repository in ~/.ghostdrive
ghostdrive daemon                     # run it
```

## Use the SDK

```ts
import { connectLocal } from '@ghostdrive/sdk/node';

const gd = await connectLocal();                                   // ~/.ghostdrive on this machine
const kept = await gd.remember('Lease', 'The lease runs until 30 June 2027.', { tags: ['home'] });
const { hits, source } = await gd.recall('when does the lease end?');
```

The calls, errors and the MCP server that exposes the same surface to agents: [docs/SDK.md](docs/SDK.md),
[docs/MCP.md](docs/MCP.md) and [packages/sdk/README.md](packages/sdk/README.md).

## How it works

- [Protocol v3](docs/PROTOCOL-V3.md): block, key, manifest and capability formats; test vectors in
  [docs/test-vectors](docs/test-vectors/README.md).
- [Ghost ID](docs/GHOST-ID.md): identity, aliases and sealed messages.
- [Pinning](docs/PINNING.md): keeping files on the network, hot or cold.
- [Padding](docs/PADDING.md): size buckets for sealed updates.
- [Rekey](docs/REKEY.md): moving a vault to new recovery words.
- [Registry v2](docs/REGISTRY-V2.md): the recursive registry, the Base anchor and the light client.
- [Mining](docs/MINING.md) and [reward proof](docs/REWARD-PROOF.md): how DRIVE is paid for verified work.

## Contracts and testnet

The storage market and the registry anchor are in [packages/contracts](packages/contracts). How the chain parts fit
together: [docs/CHAIN.md](docs/CHAIN.md). Deployed addresses:
[packages/contracts/deployments](packages/contracts/deployments).

## Status

- **The contracts run on Base Sepolia only and are not audited.** Do not put real value in them.
- Protocol, swarm and node work between devices that can reach each other; browser-to-browser works through a relay.
- Shared links cannot be revoked yet.

## What is not here

The applications are not in this repository.

## Security

Report vulnerabilities privately (see [SECURITY.md](SECURITY.md)); please do not open public issues for them.

## License

Dual-licensed under either [Apache-2.0](LICENSE-APACHE) or [MIT](LICENSE-MIT), at your option. Copyright 2026
Neyra Labs ([NOTICE](NOTICE)).
