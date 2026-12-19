# @ghostdrive/node

A local Ghostdrive node: encrypted, content-addressed, peer-to-peer storage. No servers required.

```sh
npm install && npm run build
node dist/cli.js init                 # creates ~/.ghostdrive; the node key is sealed with the OS keychain
node dist/cli.js init --storage-only  # a server or backup machine that never holds your vault
node dist/cli.js daemon               # P2P on tcp/4369, API on 127.0.0.1:5369
node dist/cli.js add ./movie.mp4      # prints a read capability: drive369:v3:<cid>:<key>
node dist/cli.js get <capability>     # fetches locally or from the swarm, verifies, decrypts
node dist/cli.js connect /ip4/1.2.3.4/tcp/4369/p2p/12D3Koo…
node dist/cli.js status
node dist/cli.js peers
node dist/cli.js ls
node dist/cli.js verify <capability>
node dist/cli.js import <capability>
node dist/cli.js audit
```

- Peers on the same LAN find each other with mDNS; others via `connect` or `bootstrap` in `config.json`.
- A public relay and bootstrap node for browser clients: `ghostdrive init --public relay.example.com`, a TLS proxy on
  443, `ghostdrive addr` for the address to hand to a client's bootstrap setting, and `ghostdrive check <addr>` from
  any machine to prove browsers can use it.
- Browsers reach the node over WebSockets (`tcp/4370/ws` by default). The node is also a circuit relay, so
  browsers behind NAT get `/p2p-circuit/webrtc` addresses and exchange blocks with each other over direct WebRTC.
- Blocks are standard CIDv1 raw IPFS blocks of at most 256 KiB, stored under `~/.ghostdrive/blocks`.
- Every block fetched from a peer is hash-verified before it is stored; readers re-announce what they hold, so
  popular files get more seeders.
- The local API requires the bearer token in `~/.ghostdrive/api.token`.

## Relay services and agents

These run inside the daemon once turned on (each prints its own `--help`):

```sh
ghostdrive pulse 4371                       # online devices, nodes, anonymous member tickets
ghostdrive faucet-key <file>                # make the faucet relayer key once (owner-only file)
ghostdrive faucet 4374                      # the testnet faucet relay
ghostdrive mcp                              # this node as memory, files and messages for an agent (docs/MCP.md)
```

Each listens on 127.0.0.1; on a public relay, put a tunnel or proxy with path rules in front of it.
`ghostdrive --help` lists every command.

Protocol details: `docs/PROTOCOL-V3.md`.

## Storage provider (StorageEscrow deals)

```sh
ghostdrive provider setup --rpc https://sepolia.base.org --escrow 0x…   # once
ghostdrive commit <cap>                       # root + segmentCount the deal owner puts in createDeal
ghostdrive erasure <cap> --k 10 --m 4 --out layout.json   # stores parity; one deal root per provider (any 4 of 14 may vanish)
ghostdrive provider add-shard <dealId> layout.json --index <i>   # serve shard i; rebuilds lost shards from the other providers
ghostdrive provider offers --min-price 5 --max-stake 100   # accept deal offers automatically after checking chain + data
ghostdrive provider add <dealId> <cap>        # after acceptDeal
ghostdrive provider setup --rpc <url> --escrow <addr> --registry <addr>
ghostdrive provider register --endpoint <multiaddr/p2p/id> --price <units> --capacity <GiB> --stake <units> --region DE
ghostdrive market --count 14 --shard-gib 1    # providers ranked by escrow reputation; the 14 an RS(10,4) deal would use
GHOSTDRIVE_PROVIDER_KEY=0x… ghostdrive daemon  # proves every epoch, repairs lost or corrupt blocks from peers
```

Every few seconds the daemon checks each deal: missing or corrupt blocks are fetched again from the swarm and
verified against their CIDs, then the deal's challenges (default 32) for any open epoch are answered with `submitProof`. The key
is read from the environment and never written to disk. Tested end to end in
`packages/contracts/test/ProviderAutomation.ts`.
