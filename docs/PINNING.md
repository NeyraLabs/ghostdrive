# Pinning: keeping files on the network, hot or cold

A pin keeps one of your files on storage nodes that are paid through StorageEscrow deals. A node is paid for an epoch
only when it proves, with a Merkle proof over segments chosen by public randomness (a drand beacon on the networks that
use one), that it still holds the data. Two missed epochs in a row fail the deal and the unspent escrow returns to the
owner. Providers hold ciphertext only, padded to size classes; they never see names, types or keys.

This page describes the mechanism as implemented in `packages/protocol/src/pinning.ts` and
`packages/protocol/src/replicas.ts`.

## Tiers

| Tier | What it is | Layout | Epoch and challenges | List price (person pays) |
| --- | --- | --- | --- | --- |
| **Local** | Your devices and your own node | Yours | none | Free |
| **Cold** | Erasure-coded across independent providers | k data shards and m parity shards, any k rebuild the file | 12 h epochs, 16 challenges | $3.69 per TiB-month |
| **Hot** | Three full copies on SSD providers of a pinned hot list | k = 1, m = 2: any one shard is the whole file | 6 h epochs, 16 challenges | $11.07 per TiB-month (3 × cold) |

Layouts: hot is always k = 1, m = 2. Cold uses k = min(10, number of blocks) data shards and m = max(2, ⌈0.4 × k⌉)
parity shards, so a small file is not split into fourteen shards. Hot shards may be held only by providers on the hot
list, and a hot list needs at least three providers.

## Pricing

Prices are set in US dollars per TiB-month of the person's data and converted to token units at a stated token price,
so a quote means the same on a test network and on a main network. For a file of `bytes` bytes pinned for `months`
30-day months with layout (k, m), shards = k + m:

- shard size = ⌈bytes ÷ k⌉, billed per whole GiB, at least 1 GiB per shard;
- price per shard-GiB-month = list price per TiB-month ÷ 1024 × k ÷ shards;
- epochs = ⌈months × 30 days ÷ epoch length⌉;
- the owner escrows price per shard-GiB-epoch × billed GiB per shard × shards × epochs.

Token amounts are in the token's base units (10^-decimals of a token). The price in tokens is first taken to 12
fractional digits, then converted to base units (rounded to the nearest unit for a token with fewer than 12 decimals),
and is never below 1.
The 1-GiB minimum means a very small file pays for 1 GiB on each shard.

By default a node makes its pins unlinkable, and then rounds the term up to a bucket (1, 3, 6 or 12 months), so a quote
can cover more months than the number asked for.

## Unique replicas

A hot pin keeps three copies. Without further measures the three shards of an RS(1,2) layout would be the file, the
file again and a constant multiple of it, so one operator holding two of them could store one and answer both deals'
challenges. With unique replicas (scheme `ghostdrive/replica/v1`) every deal stores its shard whitened with a key of
its own:

```
k_set = HKDF-SHA256(owner vault root, salt = scheme, info = "set:" ‖ set id)
k_d   = HKDF-SHA256(k_set, salt = scheme, info = "deal:" ‖ shard index ‖ ":" ‖ nonce)
w_i   = block_i ⊕ ChaCha20(k_d, nonce = u32le(i) ‖ 0^8)
```

The nonce is fresh for every deal, so a replacement, or the same provider offered the same shard twice, gets different
bytes. The deal commits to the whitened blocks (their own root and segments); the escrow and its proofs are unchanged.
Answering another deal's challenges takes that deal's whole copy, or its `k_d`, which no provider is sent. Whitening is
not encryption: the blocks are already ciphertext.

Planned: reads by someone other than the owner will use a sealed per-file manifest that carries the
`k_d` of each deal that reader may read, never `k_set`, so a reader that is also a provider can pair up only the deals
it was given. This is not built yet: today only the owner's node derives `k_set`, from its vault root.

`packages/protocol/bench/replicas.ts` measures the cost of whitening.

## Proof frequency

A deal proves itself once per epoch, and a proof costs gas in proportion to its challenges. The tiers in
`packages/protocol/src/pinning.ts`: hot proves every 6 h with 16 challenges, cold every 12 h with 16. Each challenge
picks one segment of the deal; a proof passes with probability f^c, where f is the share of segments the provider can
still answer and c the challenges, and two missed epochs in a row fail the deal. Deals opened before a change of terms
keep their own terms.

A challenge picks a segment uniformly from the whole padded tree. Unlinkable pins (below) pad each shard with zeros,
which a provider can regenerate, so only the real share r = real ÷ padded segments says anything about the data: with a
fixed c, a provider that dropped a share δ of the real data passes with (1 − δr)^c. `challengesForShard`
(`packages/protocol/src/unlinkable.ts`) therefore opens a padded deal with c = ⌈base ÷ r⌉ challenges, so that
(1 − δr)^c is close to e^(−base·δ), the same as an unpadded deal of `base` challenges. The escrow allows at most 64
(`StorageEscrow.MAX_CHALLENGES`), so a shard whose real data is under a quarter of its bucket is checked as if by 64·r:
there detection is slower. Challenges are a per-deal parameter, so this needs no contract change.

## Retrieval probes

Storage proofs show a provider still *holds* a shard; they do not show it still *hands it over*. So the owner's node
checks reads too (`packages/protocol/src/retrievalProbe.ts`, `packages/node/src/retrievalProber.ts`):

- **Looks like a read.** A probe is an ordinary want-list on `/ghostdrive/block/1.1.0` from the owner's node: a run of
  1–16 consecutive blocks of one placed shard, from a random offset, through the same `fetchManyFrom` a read uses, which
  checks each block against its CID. Nothing in it says "audit". Gaps between probes are at least 5 minutes plus an
  exponential (mean 45 minutes, at most 4 hours), so they are never aligned to the proof epochs. The fetched blocks are
  only counted and checked: they are not written to the owner's store.
- **Budgeted.** At most 48 probes and 64 MiB a day per node, none while a Mac runs on battery (`pmset`).
  `GHOSTDRIVE_PROBES=off` turns them off.
- **Repair.** Three failed probes of one shard that span at least two hours, with no pass since, hand the shard to the
  keeper (`ShardKeeper.retire`): it is rebuilt and placed with another provider. The old deal runs to its end.
- **Reported, privately.** Once a day's probes exist, the node signs one `probe_report` with a key of that day
  (`epochSigner`: a fresh Ed25519 seed from the SHA-256 of the Ghost ID's signature over
  `ghostdrive/probe-epoch/v1/<day>`), never with the Ghost ID itself. Per provider it holds pass and fail counts and a
  latency bucket (≤250 ms, ≤1 s, ≤4 s, slower), and nothing else. It is filed on the rendezvous relays under
  `gdprobe<day>s<shard>`, one of 16 shards, and read back by other owners' nodes. A relay learns that someone checked
  these providers today, not who, and cannot tie two days' reports of one owner together.
- **Scored.** For each provider and day, each reporting key is one vote (its latest report counts) and the day's median
  is taken after trimming a fifth from each end when there are at least 5 reporters. The score is the median over the
  last 7 days on which at least 3 owners reported, so a lone key on a quiet day moves nothing. A few owners can neither
  sink nor lift a provider; many fake Ghost IDs still could.
- **Shown.** `ghostdrive probes` and `GET /v1/probes` print the scores and a proposed hot rating (`hotRating()`:
  availability × speed, for providers seen at least 14 days). The rating is not applied: scores are an input, not a gate.

## Unlinkable pins

What a chain observer could read from a pin: the owner's wallet opened every deal, three hot copies shared one root,
sizes were exact to 1 KiB and all deals of a file opened in one block. Code: `packages/protocol/src/unlinkable.ts`,
`packages/node/src/dealWallets.ts`, `ShardKeeper` in `packages/node/src/replacement.ts`. The contracts are unchanged.

- **A fresh wallet per deal.** Deal wallet *i* is BIP-32 `m/369'/1'/i'` from an HMAC-SHA512 seed
  (`ghostdrive/deal-wallets/v1`) of the owner key: the owner key restores every one, and `owner.json` keeps only
  indexes, addresses and states. A deal is opened from its own wallet, so `DealCreated.owner` is a one-time address.
- **Funded ahead, in fixed amounts.** A deal wallet only ever receives 1, 10, 100 or 1000 tokens and one fixed sliver of
  ETH (0.00002 ETH, about ten deals of gas on Base), ahead of need and after a random delay, so a new pin takes a wallet
  funded hours before, not one funded in the block before its deal.
- **Buckets.** A deal's segment count is padded with zeros up to 64 KiB, 1 MiB, 16 MiB, 256 MiB, then doubling (the
  provider appends the same zeros), and its term is rounded up to 1, 3, 6 or 12 months.
- **Spread.** The deals of one pin open 10–120 minutes apart; a repair waits 1–10 minutes.
- **Probe reports** are signed with a day key (above), so a relay does not tie a Ghost ID to the providers it pins with.

Still visible: who funds the deal wallets (the top-ups come from the main wallet, so the funding graph links them after
the fact), the timing of top-ups and deals within the windows, and the IP address and peer id a provider sees during
the upload. Deals opened before this change keep their main-wallet link.

## Operator cohorts

Distinct wallets, peers and subnets keep one machine or one network from holding more than one shard of a file, but one
operator can run many of them. A **cohort** is the set of providers one party controls, and a file of k + m shards keeps
**at most m in one cohort**, so losing a whole operator (an account closed, a bill unpaid, a jurisdiction) still leaves
k: cold RS(10,4) at most 4 shards per operator, hot at most 2 of its 3 copies. Code:
`packages/protocol/src/cohorts.ts`.

Where a provider's cohort comes from, first answer wins:

1. the owner's map in `owner.json` (`ghostdrive owner cohort <label> <wallet…>`);
2. what the provider declares (`ghostdrive provider setup … --operator <label>` or `GHOSTDRIVE_OPERATOR`), sent over
   the authenticated provider-id stream when the owner checks its endpoint; the label is off chain;
3. a hand-pinned hot list (`hot-list`) counts as one cohort until its providers declare otherwise;
4. otherwise the wallet itself.

A declaration is only trusted to group providers: an operator that names itself helps owners; one that hides behind
many wallets is a Sybil, which no label stops.

**Placement** fills operators that hold nothing of the file first, then operators under the cap. When the market is too
thin it still places (the machine and network rules never bend) and the pin says so: `operators` in `ghostdrive stores`
and a `cohort-risk` line in the daemon log. **Rebalance** (on by default; `ghostdrive owner setup … --rebalance off`):
once every shard is placed, the keeper moves one excess shard per file per hour to an operator under the cap. The
escrow has no early exit, so the moved shard's old deal runs to its end and both deals are paid meanwhile.

## How an operator enables pinning

The node that pays for pins is configured once with the chain terms, and runs with a funded wallet in its environment:

```
ghostdrive owner setup --rpc <url> --escrow <StorageEscrow address> --registry <ProviderRegistry address> \
  --token <token address> [--hot <comma-separated provider wallets>]
GHOSTDRIVE_OWNER_KEY=<wallet that pays for deals> ghostdrive daemon
ghostdrive pin <cap> --tier hot --months 1 --quote   # price only
ghostdrive pin <cap> --tier hot --months 1           # pin
ghostdrive pins                                      # status
ghostdrive unpin <id>
```

`GHOSTDRIVE_OWNER_KEY` is read from the daemon's environment and is not stored on disk. `--quote` prints the price and
pins nothing. `ghostdrive unpin` stops keeping the pin: its open deals run out and are not replaced.
