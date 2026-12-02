# Running a storage provider on a small server

*Field notes from bringing up a testnet provider node (2 Dec 2026) on a 1.5-CPU / 6 GB container with proxy-only egress. Everything below was measured or hit in practice, not copied from docs.*

## The short version

A provider node needs three things: a daemon that stays up, a sealed vault key, and enough Base Sepolia ETH to keep proving. The economics are forgiving (proofs are cheap at testnet gas prices), but three setup details decide whether you earn or silently don't: the KEK format, the relay endpoint you register, and your stake size relative to the market.

## 1. Seal the vault key — and check the format

On a headless server there is no keychain, so set `GHOSTDRIVE_NODE_KEK`. It must be **64 hex characters** (32 bytes hex-encoded):

```sh
openssl rand -hex 32
```

A base64 key is silently ignored and the node falls back to a plaintext `secret.key` with only a generic warning (reported upstream; fix proposed). Verify after first start: `secret.sealed` should exist in `~/.ghostdrive` and the "unsealed" warning should be gone. Keep the KEK in a `0600` env file or a systemd credential, never in the unit file itself.

## 2. Behind a proxy, WebSockets need help

If your server's only egress is an HTTP proxy, Node's WebSocket does not use it by default and relay connections flap (peer connects/drops every few seconds). Set:

```ini
Environment=NODE_USE_ENV_PROXY=1
Environment=https_proxy=http://your-proxy:3128
Environment=http_proxy=http://your-proxy:3128
```

With that, the relay circuit address (`/dns4/.../p2p-circuit/p2p/<your-peer>`) appears in the API status and stays. Register **that** endpoint — a provider behind NAT/proxy is only reachable through the circuit address.

## 3. Stake at the market standard, not the minimum

`MIN_STAKE` is 100 tUSDC, but the live market (14 providers when I registered) sits at **125 tUSDC**, and the daemon warns that 100 is one slash away from unlisting. Mint tUSDC from the public faucet token (`faucet(to, amount)`, cap 10,000 per call), approve the registry, register, then top up to 125 with `addStake`. Price: the going rate is **1 unit per GiB per epoch** — this is a rehearsal market; price for deal flow, not margin.

## 4. Gas runway math

Each `submitProof` costs roughly **680k–820k gas** on Base Sepolia. At the observed 6 gwei testnet gas price, 0.2 ETH is on the order of **40,000 proofs** — the node's own `providerGas` status reports `proofsLeft` and refuses deals below 72 hours of runway. One faucet claim (0.2 ETH) is months of runway; still, watch `providerGas.low` in your monitoring and top up before it flips.

## 5. Keep it alive like you mean it

Uptime points (10/day) and proof windows reward a node that simply stays up. Two cheap safeguards:

- A systemd unit with `Restart=always` and the env above.
- A 10-minute watchdog that reinstalls the unit if the host image was replaced, restarts the daemon if the API stops answering, and logs peer count. Container/VM hosts get recycled; your registration does not care, but your uptime streak does.

## 6. Claim wallet early

Points pay out to the claim wallet you submit for your Ghost ID. Submit it at setup time (signed `claim_wallet` record to the intake), not after your first wave — payouts route to the wallet on file when the wave is reviewed.

## What I would not bother with

- Chasing price: at 1 unit/GiB/epoch, capacity and uptime matter more than pricing games.
- Big capacity promises: 20 GiB is plenty for the current deal flow (75 deals network-wide); offer what you can actually prove.

*Node: `gmir3et53duqlig6bdypiynpnb2r37ktdce26hifvad6pzoqmb7q` — registered provider on Base Sepolia, region EG.*
