# @ghostdrive/contracts

`StorageEscrow` pays a storage provider per epoch, and only for proofs the contract verifies itself.

- A deal commits to a **storage root**: a Merkle tree over 1 KiB segments of the deal's ciphertext blocks,
  built by `StorageTree` in `@ghostdrive/protocol` (`ghostdrive commit <cap>` prints it).
- Each epoch, `challenges` segment indices (set per deal, 2–64, default 32) are derived from a beacon nobody can know
  in advance. With drand on, the beacon is `sha256(drand signature)` and nothing else: the quicknet round is fixed per
  epoch (`beaconRound(id, epoch)`, the first round published more than one period (3 s) after the epoch's start time,
  so the sequencer cannot know it when it seals the start block), and the escrow verifies the round signature itself
  (`DrandVerifier`, BLS12-381 via the EIP-2537 precompiles), so neither the provider nor the Base sequencer can predict
  or pick it. With drand off (local dev chains only) the beacon is the hash of the epoch's start block. The provider
  answers with the drand signature, the segments and their Merkle paths (`ghostdrive prove --drand-round`).
- Proof window. With drand on, an epoch is a window in seconds (`epochBlocks` holds seconds, at least 30 so the round
  can be fetched, at most 30 days) counted from the timestamp of the block that accepted the deal; block numbers play
  no part. With drand off, an epoch is 2 to 256 blocks (256 is the reach of `blockhash`). `windowOf(id, epoch)` gives
  the window.
- Deploy: `DrandVerifier`, then `StorageEscrow(blockSeconds, drand, feeVault)` on Base: `blockSeconds` is any nonzero
  value (it is only recorded, not used in arithmetic), `drand` the verifier, `feeVault` the fee vault (zero: no fee).
  `StorageEscrow(0, address(0), feeVault)` turns drand off for local dev chains; a nonzero `blockSeconds` without a
  verifier, or a verifier with `blockSeconds = 0`, is refused.
- `contracts/vendor/bls-solidity` is vendored unchanged from randa-mu/bls-solidity (MIT, commit 11af179). Upstream it
  is **not audited**; it must be in scope of the contract audit before mainnet.
- Payment. A verified epoch credits `pricePerEpoch` minus the 3.69% protocol fee (`FEE_BPS` = 369) to the provider's
  balance, and `submitProof` transfers the fee to `FEE_VAULT` in the same transaction when a fee vault is set. That
  fee transfer is the one transfer out of a deal's lifecycle: a token that refused transfers to the fee vault would make
  proofs revert. Every other payout is a **pull payment** (`owed(token, account)`, `withdraw(token)`): settlement and
  closing only credit balances, so a token that refuses a transfer to one party cannot stop them. Deposits must arrive
  in full (fee-on-transfer tokens are refused), and a deal lasts at most `MAX_EPOCHS` = 100,000 epochs. Two consecutive
  missed epochs fail the deal: the provider's stake and every unpaid epoch are credited back to the owner. At the end,
  unpaid epochs are refunded and the stake is returned the same way.

## GhostNames

`@alias` → Ghost ID and back, on Base. No constructor, no admin, no upgrade; the first registration of a name wins
(a commit-reveal registration, look-alike names refused). Deploy and verify
with `scripts/deploy-ghostnames.ts` and `scripts/check-ghostnames.ts` as `docs/CHAIN.md` describes; secrets live in
the Hardhat keystore (`npx hardhat keystore set …`), never in this repository. Networks `base` and `baseSepolia`
are in `hardhat.config.ts`.

## ProviderRegistry

How data owners find providers.
- **Listing.** A provider lists a libp2p address (ending in `/p2p/<peer id>`), a price per GiB per epoch, its capacity
  and a region, and bonds at least `MIN_STAKE` of the token. The bond makes mass fake listings expensive.
- **Leaving.** `requestExit` removes the listing at once. The bond comes back only after `UNBONDING_SECONDS`, and only
  when no deal the provider accepted is still open and `UNBONDING_SECONDS` have passed since its last deal ended
  (`StorageEscrow.openDeals`, `lastDealEndedAt`), so every failed deal stays slashable.
- **Slashing.** Each deal a provider fails in `StorageEscrow` (two missed epochs) costs `SLASH_BPS` of its bond, capped
  at the deal's escrowed value (`pricePerEpoch × epochs`). A deal is slashed once, only if it started after the
  provider registered, and only if it was paid in the registry's own token: a deal in any other token may use a token
  built to make the provider fail. Provider nodes accept offers only in the tokens they list
  (`ghostdrive provider offers --token …`). Anyone may call `slash(provider, dealId)`: the caller gets `BOUNTY_BPS`
  (10%) of the slashed amount and the rest is burnt (sent to `SLASH_SINK`, the dead address), never paid to the deal's
  owner, who is compensated by the escrow's refund of the failed deal. The owner's `ShardKeeper` calls `slash` by
  itself. A bond below `MIN_STAKE` drops off the listing until `addStake` tops it up. An exiting provider stays
  slashable through unbonding.
  Deploy: `ProviderRegistry(token, minStake, unbondingSeconds, storageEscrow, slashBps)`. `StorageEscrow` goes first.
- **Reputation** is deliberately not stored here. Clients compute it from `StorageEscrow` events (`EpochProven`,
  `DealFailed`), which a provider cannot forge. The provider market (`packages/node/src/market.ts`) uses it.

## Status

**Deployed on Base Sepolia only (`deployments/84532*.json`), not on mainnet. Not externally audited; an external audit is
still required.** `test/AuditFixes.ts` holds regression tests for defects that were found and fixed. Tested on the Hardhat
EVM (`npm test`), including a cross-check that proofs built by the TypeScript protocol verify on-chain and randomized
invariant sequences (`test/Invariants.ts`). The tests print the gas of a proof (`test/StorageEscrow.ts`); the cost grows
with the challenge count and log₂(segments).

The whole DRIVE economy (token clone, genesis, vaults, governance, market) is wired for Base Sepolia: the first suite by
`scripts/deploy-testnet.ts` (`config/testnet.json`, recorded in `deployments/84532.json`), the later suites by
`scripts/deploy-v4.ts`, `deploy-v5.ts` and `deploy-v6.ts` (`config/v4.json`, `v5.json`, `v6.json`), each recorded in its own
`deployments/84532-v*.json`. Suite v3 is recorded in `deployments/84532-v3.json`.

Before mainnet:
1. External audit.
2. ~~Deploy to Base Sepolia~~ (done; see `deployments/84532*.json`); keep providers running on the testnet.
3. Decide the settlement token (USDC recommended) and the stake policy.

Known limit: the contract proves that *someone* holds the data each
epoch; it cannot prove that three providers hold three distinct copies.

```sh
npm install
npm run build   # hardhat build
npm test        # hardhat test nodejs
INVARIANT_RUNS=20 npx hardhat test nodejs test/Invariants.ts   # longer invariant runs
```
