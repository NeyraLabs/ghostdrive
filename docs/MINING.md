# Mining: how DRIVE is paid for verified work

DRIVE has a fixed supply of 369,000,000 with 18 decimals; the testnet stand-in `TestDRIVE` mints that supply once in
its constructor and has no mint function. The mining reserve is a share of that supply moved once into a mining vault;
nothing is ever minted. Code: `packages/protocol/src/emission.ts`, `packages/protocol/src/miningClaims.ts`,
`packages/contracts/contracts/MiningVault.sol` and `MiningVaultV4.sol`.

Two vault contracts exist. `MiningVault` is the one the sections below describe; suite v3 (`84532-v3.json`) and
`packages/contracts/scripts/deploy-mining-vault.ts` deploy it. The first testnet suite (`84532.json`) deployed an earlier
version of it (eight constructor arguments, before the unlinkable notes and the registry binding described below). The
testnet suites v4, v5 and v6 deploy `MiningVaultV4`, the same settlement with extra rules on chain: see **MiningVaultV4**
below.

The reserve numbers in this document (72.99% of supply, Proof-of-Utility 69.30%, knowledge 3.69% on a first-year table)
are the `table7` profile of `economy.json`, which the first two suites (`84532.json`, `84532-v3.json`) read; suite v4 reads
`packages/contracts/config/v4.json` with the same shares. Suites v5 and v6 read `packages/contracts/config/v5.json` and `v6.json`:
90% of supply is mined, in two vaults on the same 369-year curve, Proof-of-Utility 81% (298,890,000 DRIVE) and knowledge 9%
(33,210,000 DRIVE). The records in `packages/contracts/deployments/` hold the tables each suite deployed:

| Record | Config | Contract | Utility reserve, year 1 | Knowledge reserve, year 1 |
|---|---|---|---|---|
| `84532.json` | `economy.json` `table7` | earlier `MiningVault` | 255,717,000 DRIVE, 4,763,327 | 13,616,100 DRIVE, 253,631 (369-year curve) |
| `84532-v3.json` | `economy.json` `table7` | `MiningVault` | 255,717,000 DRIVE, 4,763,327 | 13,616,100 DRIVE, all of it in year 1 |
| `84532-v4.json` | `packages/contracts/config/v4.json` | `MiningVaultV4` | 255,717,000 DRIVE, 4,763,327 | 13,616,100 DRIVE, all of it in year 1 |
| `84532-v5.json` | `packages/contracts/config/v5.json` | `MiningVaultV4` | 298,890,000 DRIVE, 5,567,525 | 33,210,000 DRIVE, 618,613 (369-year curve) |
| `84532-v6.json` | `packages/contracts/config/v6.json` | `MiningVaultV4` | 298,890,000 DRIVE, 5,567,525 | 33,210,000 DRIVE, 618,613 (369-year curve) |

## Reserve: 72.99% of supply, two vaults

72.99% of the supply (269,333,100 DRIVE) goes to mining, in two vaults that run the same contract with different release schedules:

| Vault | Share | DRIVE | Pays for |
|---|---|---|---|
| Proof-of-Utility | 69.30% | 255,717,000 | verified storage, compute and retrieval by nodes (budget split 63 / 27 / 10) |
| Knowledge mining | 3.69% | 13,616,100 | rights-cleared knowledge a pinned model actually used (E4) and that measurably helped (E5); **closed until a comparative experiment is published** |

The knowledge economy is the unproven part of the design, which is why its vault is small and gated. The
earlier equal-vaults proposal remains as the `mining-md` profile in `packages/contracts/config/economy.json`.

## Emission

The two vaults run on different clocks:

| Vault | Reserve | Schedule | Day 1 |
|---|---|---|---|
| Proof-of-Utility | 255,717,000 DRIVE (69.30%) | 369 years, halving every 36.9 (`emissionTable`) | ~13,050 DRIVE |
| Knowledge | 13,616,100 DRIVE (3.69%) | **the first year after it opens**, linear by day (`firstYearTable`) | ~37,304 DRIVE |

### Utility: 369 years, halving every 36.9

```
cumulative(y) = M · (1 − 2^(−10·y/369)) / (1 − 2^(−10))      y = 0 … 369
```

A smooth curve with ten halvings. The vault stores the 370 cumulative values in wei and releases linearly by day
inside each year, so its total over 369 years is exactly M:

| Year | Utility vault / year | Per day |
|---|---|---|
| 1 | 4,763,327 | ~13,050 |
| 10 | 4,022,430 | ~11,020 |
| 37 | 2,422,270 | ~6,636 |
| 74 | 1,208,862 | ~3,312 |
| 369 | 4,740 | ~13 |

Half of the reserve is released in the first ~37 years, 85% in the first 100. The schedule is a ceiling: a day with
no verified work leaves its budget in the vault, and the epoch runner releases unspent carry at 1/369 per day
(`dailyBudget`), so a quiet period never becomes a later dump.

### Knowledge: the first contributors' year

The 3.69% knowledge vault is for the network's first contributors: after testnet, once governance opens it (after a
comparative experiment is published), people mine it during that first year by contributing knowledge a model actually
used (E4) and that measurably helped (E5). The long-term mining is the utility vault above.

- **Table.** `firstYearTable(13,616,100 DRIVE)` = `[0, R, R, … R]`: the same 370-entry shape, so `MiningVault.sol`
  reads it unchanged (the contract accepts a table that stays flat after year 1). On chain the
  ceiling grows linearly from `start` and reaches the whole reserve on day 365: 37,304.38 DRIVE a day, exact to the
  wei (the 365 daily releases sum to 13,616,100 exactly).
- **The year starts at the opening, not at deployment.** `start` is immutable and the unlock clock does not stop
  while paused, so the knowledge vault is deployed with `start` = the day governance opens it, and funded only then.
  If the opening date moves, the unfunded vault is simply replaced: deploying early and pausing would let the year run
  out while closed.
- **Budget per epoch.** Whatever is still unallocated, spread evenly over the days left in the year:
  `budget(day) = (reserve − allocated so far) / (365 − day)`. A quiet day's share moves to the remaining days instead
  of being lost or dumped, the last day of the year may allocate all that is left, and the total never exceeds the
  vault's on-chain ceiling for that day (property-tested in `emission.test.ts`).
- **After day 365.** Anything not allocated in the year (days with no verified work, rounding) keeps paying
  contributors: each later epoch may allocate 1/30 of what is left, rounded up, until it is gone, usually within a
  few months. It does not return to the DAO or anyone else, because the vault has no withdraw by design: no function
  moves tokens except `claim` and `claimNote`, and keeping it that way is worth more than recovering a remainder.
- **Unchanged:** the 3.69% per-account daily cap (from day 30 of the vault), the approved operator list, the 2-of-3
  evaluators, the challenge window and the experiment hash the epoch runner requires.

## Knowledge score, evidence and the closed vault

- **Knowledge score** is `K = Consent · Rights · Quality² · Novelty · Utility · √(1 + Corroboration)`, with Quality the
  LEAN score (not published here) and Utility the measured E5 effect (`ledger.ts knowledgeWeight`).
- **Evidence ladder** E0 submitted … E6 settled; the ledger's finalize is E6.
- **Knowledge mining is closed** until a comparative experiment is published: the epoch runner refuses the knowledge
  vault without the sha256 of that artifact, and the proposal records it.
- **Allocation** is 69.30% / 3.69% (`economy.json`, active profile `table7`).

## One epoch (one day)

1. **Work is proven** by receipts (`ReceiptBody` and the replay in `packages/protocol/src/receiptChain.ts`): E4 (applied in a pinned training job) and E5 (measured on a held-out
   test, utility = lower confidence bound). Uploads and storage alone earn nothing here.
2. **The budget is split** (`ledger.ts`): `r_i = B · K_i / ΣK`, integer wei, largest remainder so the batch sums
   exactly to the budget. The more verified work, the less each unit earns: the network's "difficulty".
3. **The batch is proven** (`RewardBatchProgram`): eligible with its weight, never paid twice, proportional, budget
   fully used. The proof is checked off-chain; its hash goes on-chain with the root.
4. **Entitlements accumulate** (`miningClaims.ts`): each account's total since genesis, in wei, in a Merkle tree.
5. **The committee signs** (EIP-712, domain `DRIVE MiningVault` v2 with chain id and vault address) the root, its
   total, the proof hash, the final root it builds on (`prevEpoch`, `prevRoot`) and an expiry (`validUntil`); k of n
   evaluators; anyone submits `propose`. Epochs are consecutive: each proposal is `lastEpoch + 1`.
6. **Challenge window** (7 days by default): the guardian can veto a bad root.
7. **Claim**: after the window, `claim(account, cumulative, proof)` pays everything earned and not yet claimed, in
   one transaction, however many days it covers. Rewards of a few wei simply accumulate.

## Running an epoch

Once a day per vault, the operator runs the epoch runner, which turns the day's inputs into the next vault state and a
proposal. The arithmetic is published: `runMiningEpoch` in `packages/protocol/src/miningEpoch.ts` takes the vault state,
the ledger built from the day's receipt chains (with the curator and E5 scores) and each contribution's payout address
(kept off-chain), and returns the next state and a proposal: the root, the cumulative total, the proof hash, the digest to
sign and every account's claim proof (`miningClaims.ts`). The reward-batch proof (`docs/REWARD-PROOF.md`) is made beside it when the batch is a single proportional split. The runner signs and sends
nothing. The command-line wrapper that reads a day's files and writes `proposal.json` is operator tooling and is not part
of this repository; an operator wraps `runMiningEpoch` and keeps the state, which is plain JSON, in a file or a database.

Then each evaluator checks the proposal (its hash, the totals, and the reward-batch proof against the pinned key, with the
circuit's tooling that is not in this repository) and signs the EIP-712 `Root` (the proposal's `digest`; `eth_signTypedData_v4`, never EIP-191) with their own key;
anyone submits `propose(epoch, root, total, proofHash, validUntil, signatures)`. The signature commits to the vault's
current final root (`prevEpoch`, `prevRoot`) and expires at `validUntil`, so a stale or leaked signature cannot
be replayed later. The vault takes consecutive epochs (`epoch` = `lastEpoch() + 1`) and one pending root at a time.

- **Overlapping days.** Day n+1 runs while day n is still in its challenge window, so the state keeps the list of
  contributions already allocated and never pays them again. Only one root can be pending, so during a 7-day window
  the days accumulate and the next root (the next consecutive epoch) carries all of them: totals are cumulative. If a root is vetoed, restore the state saved before that day and run
  the day again with the dispute resolved.
- **Corrections never lower a total.** The vault counts what was claimed against the root's total, so a corrected
  root that lowers an account below what it already claimed would lock everyone else out. A dispute
  found after a root is final becomes a correction (address → wei owed): the runner records it in `state.debts`,
  withholds it from that address's next allocations and returns it to the carry. `assertNoDecrease` refuses any
  epoch whose cumulative totals would go down.
- **Finalizing.** `packages/contracts/scripts/keeper-finalize.ts` (dry run by default, `SUBMIT=1` to send) finalizes the matured roots
  of the vaults in `deployments/<chainId>.json` (the first suite's record). Run it from a timer (for example every 15 minutes, installed by the operator) on a machine where a low-balance
  key may pay the gas; nothing is installed for you.
- **Cap.** From day 30, no payout account receives more than 3.69% of a day's budget, however many contributions
  it holds (`cappedWeights`, reward policy v3). The cap is water-filled: what a capped account cannot take goes to
  the accounts under the cap, in proportion, so one large or one prolific contributor no longer shrinks everyone's
  day. Only when every account is capped (fewer than 28 accounts) does part of the budget go back to the carry. The
  capped weights are shares of 2^40 and the batch is still an ordinary proportional split, so the reward proof is
  unchanged (same circuit, same pinned key). The runner checks the result: an account over the cap stops the epoch.
- **Operators.** Only Ghost IDs on a pinned operator list may sign the compute and evaluation receipt chains the epoch
  reads. A chain from anyone else is refused, and the runner refuses to run without a list. The list's SHA-256 is in the proposal (`operatorsHash`) and in the batch's policy hash, so the
  evaluators sign over which operators were trusted. The list starts empty; the DAO adds operators.
- **Evidence order and utility.** A receipt chain must climb in order per contribution: admitted, then job_started,
  then applied, then evaluated, in the same job; a skipped step makes the chain invalid. A utility above zero needs
  an E5 receipt and an evaluation in `day.json` (`evaluations`: plan, report, runs) whose effects the runner
  recomputes from the runs; the plan must have been frozen before the job's own signed
  job_started receipt. Still open: the operator's clock is not independent, and dropping the newest receipts of a
  chain is not detected until the chain head is anchored with the root.

## In a client

A client (not part of this repository) needs the two vault addresses and a URL serving each vault's latest
`proposal.json`. With them it can show, per vault, what an address earned, claimed and can claim now (all 18 decimals),
plus anything waiting in a challenge window and its date, and send one `claim` transaction. Without them it should say
mining has not started. The emission table is computed by `packages/protocol/src/emission.ts`, the same code the
contracts' tables are tested against, so a client that uses it cannot drift from them.

## Rehearse

Rehearse on Base Sepolia with a test token standing in for DRIVE, a short challenge window and test evaluators, using the
deploy script under **Deploy** below, before any mainnet deployment.

## Bound to the registry

Once the admin calls `setRegistryAnchor(anchor)` (once; never unset), `propose` is refused and every root must come
through `proposeAnchored(…, registryHead, …)`, where `registryHead` must equal `RegistryAnchor.latestHead()` at
that moment. The evaluators sign the `AnchoredRoot` type, which carries that head, so a batch cannot be settled
against registry state the succinct chain has not committed to, and a root computed before the registry moved on
is refused. `registryHeadOf(epoch)` records which head each epoch consumed. The epoch runner takes
the registry head and then produces the anchored form. An anchor with no checkpoint yet means no reward.

The admin (the DAO timelock) can also `pause()` a vault. Pausing stops claims and the challenge clock, not the
unlock clock, so the knowledge vault is deployed with `start` = its opening day (the governance proposal that opens it
carries the experiment's hash) rather than deployed early and paused.

## Unlinkable notes

The cumulative claims tree is public: `address → total` for everyone, and every claim repeats the same address. A
contributor who does not want that gives the operator a **claim key** instead of an address: `payout` is
`stealth:0x<33-byte compressed secp256k1 key>` (`miningNotes.ts`: `claimPublicKey`, `stealthPayout`). Each epoch the
runner derives a **one-time address** for that key, as in EIP-5564 stealth addresses — ephemeral secret `r`,
`s = keccak("drive369/v3/note-share" ‖ r·P)`, `A = address(P + s·G)` — and puts the leaf `(A, epoch, amount)` into the
same root as the cumulative rows. The proposal file lists the notes with their ephemeral keys `R = r·G`; `tree.total`
counts every note ever issued (`state.notesTotal`), because old notes stay claimable.

The holder scans the list with the claim secret (`scanNotes`), recovers `p + s`, and signs
`NoteClaim(epoch, amount, recipient)` (`vaultNoteClaimDigest`, `signNoteClaim`) for any recipient. Anyone may relay
`MiningVault.claimNote(epoch, amount, recipient, proof, signature)`: the vault recovers the signer, checks the leaf
against `rootOf[epoch]` (every finalized root is kept), marks the leaf spent, and pays the recipient. On chain a note
is an address that appears once and a recipient of the holder's choosing. What stays visible: the operator that built
the tree knows `r` and `P` and can link its own notes, as it can from the receipts it settled; hiding the note from the
operator too needs a membership proof the EVM can verify, which is the next step.

## Two provers per anchor

`RegistryAnchor.publish` anchors a checkpoint only when `publisherThreshold` distinct publishers have published the
same arguments (head, count, base, proof hash); until then each call records an endorsement, and a prover that
computed a different head never completes anyone else's. Threshold 1 is the single-prover behaviour; the testnet anchor
should run with 2 and a second prover on another administration.

## Storage pays from the utility vault

Proof-of-Utility storage is wired end to end in the epoch tooling. A provider earns DRIVE for an epoch only when `StorageEscrow`
verified its possession proof on chain. For each escrow on an allow-list, the operator tooling reads
`EpochProven`, reads each deal for its provider, size and epoch length, and has the pinned operator (a key generated
on an operator node, on the operator list) sign one `storage_service` receipt per proven epoch
(`packages/protocol/src/storageService.ts`). Its commitment is (chain, escrow, deal, epoch), so an epoch is paid once.
The ledger weighs a receipt by bytes × seconds kept, with no quality score, and pays the provider the receipt names.

The utility vault splits each day's budget into pools (`utilitySplitBps` in `economy.json`: storage 63,
compute 27, retrieval 10; the config of each later suite sets its own split); each pool goes only to its own entries, and an empty pool's share stays in the vault as
carry. The epoch runner takes the storage entries as input and records the escrow list's hash and the pools in the proposal;
proving is refused for pooled batches (the reward circuit proves one proportional split).

The committee does not take the operator's word for it: each evaluator signs only after re-reading every storage
receipt from the chain on the evaluator's own machine (operator tooling, not part of this repository) — the transaction must have emitted
`EpochProven(deal, epoch)` from an allow-listed escrow, and the deal's provider, size and epoch length must match —
and the evaluator refuses to sign otherwise (tested: a changed epoch, inflated bytes and an unlisted escrow are each refused with the
reason). What it does not re-check yet is the split itself: the evaluator trusts the runner's arithmetic from valid
receipts to the root.

## MiningVaultV4

Suites v4 to v6 deploy `MiningVaultV4` (`packages/contracts/contracts/MiningVaultV4.sol`): the same 369-year table,
evaluator-signed cumulative Merkle roots, challenge window, guardian veto and notes, with these differences:

- **One proposal call.** `propose(Proposal, signatures)` takes the root, the cumulative total, the proof hash, the
  registry head and the proved network power; there is no `proposeAnchored`. The registry anchor and the staking vault
  are fixed at construction. With an anchor, `registryHead` must equal `RegistryAnchor.latestHead()`; without one it
  must be zero.
- **Growth gate.** Of what the table has unlocked, 30% (`IMMEDIATE_BPS`) is payable at once; the other 70% only in
  proportion to the proved network power (bytes of proved storage, signed by the committee with each root; the vault
  keeps the highest value ever finalized) against a baseline that starts at `baseline0` and doubles every year
  (`payableAt`, `baselineAt`). What is not payable yet stays in the vault. With `baseline0 = 0`, as in the knowledge
  vaults of suites v4 to v6, the gate is off and all of what the table has unlocked is payable.
- **Per-account cap on chain.** No account is ever paid more than 3.69% (`ACCOUNT_CAP_BPS`) of what the table has
  unlocked (`accountCap`); the rest of its leaf waits until the ceiling grows.
- **Bonds.** With a staking vault set, only evaluators with the evaluator bond staked count as signers, and only
  accounts with the node bond staked can `claim`.
- **Equivocation.** `proveEquivocation` lets anyone show that an evaluator signed two different claims (root, total,
  proof hash or proved power) for the same epoch on the same parent; the staking contract (`StakingVault`, `LockStaking` in suite v6) slashes it, once per epoch.
  Re-signing the same claim is not equivocation.
- **Fixed anchor.** There is no `setRegistryAnchor`.

The guarantees below hold for `MiningVault`; `MiningVaultV4` keeps the no-withdraw, no-mint, consecutive-epoch and
no-decreasing-total rules, and its `claim` pays at most the account's cap.

## What the contract guarantees

- Claims never exceed the declared root total, and a root never exceeds what has unlocked by then.
- Root totals never go down; epochs move forward one at a time; a vetoed epoch number is not reused.
- No function moves tokens except `claim` and `claimNote` (a note claim pays one leaf of a finalized root to the recipient its one-time key signs): no withdraw, no sweep, no mint.
- The guardian can pause and veto, never pay. While paused nothing finalizes and the challenge clock stops: unpausing
  extends a pending root's window by the paused time, so a veto is always possible inside the window.
- The admin (the DAO timelock, set in the constructor before funding) sets the committee and the guardian, two-step
  (`transferAdmin` + `acceptAdmin`), and is the only one who can unpause. Replacing the committee drops a pending root.
- The challenge window is between 1 hour and 30 days.

## What it does not do

- It does not judge work. The evaluators' signatures say the batch is valid; the receipts, the E5 evaluation and
  the reward proof are what they check, and the challenge window is when anyone can dispute.
- The o1js reward proof cannot be verified by the EVM; the contract stores its hash. Moving it on-chain needs the
  circuit in a proof system Base can verify (Groth16/PLONK over BN254).
- Payouts go to a public address, so they are pseudonymous, not anonymous.
- 369 years outlives any chain we can name; migration is not built in.

## Settings

| Setting | Value |
|---|---|
| Reserve size | 72.99% of supply (269,333,100 DRIVE), `economy.json` profile `table7` (suites up to v4); 90% in suites v5 and v6 (`packages/contracts/config/v5.json`) |
| Split inside the reserve | Proof-of-Utility 69.30%, Knowledge 3.69% (knowledge closed until its experiment is published); 81% and 9% in suites v5 and v6 |
| Per-account cap | At most 3.69% of a day's budget to one payout account across all its contributions, water-filled (enforced off-chain in the ledger and checked by the runner; `MiningVaultV4` also enforces a cap on chain) |
| Evaluators | A committee with a threshold (`MiningVault`: at most 16 members); on mainnet the keys must be held by different people, off any server; the testnet committee is a stand-in |
| Guardian and admin | A guardian that can pause and veto; the DAO timelock as admin |
| Audit | Not externally audited; an external audit is required before mainnet |

## Deploy

```sh
cd packages/contracts
MINING_TOKEN=<test token> MINING_VAULT=knowledge MINING_RESERVE_DRIVE=13616100 MINING_START=2027-01-01T00:00:00Z \
MINING_ADMIN=<timelock> MINING_GUARDIAN=0x… MINING_EVALUATORS=0x…,0x…,0x… MINING_THRESHOLD=2 \
npx hardhat run ./scripts/deploy-mining-vault.ts --network baseSepolia
```

`MINING_VAULT` picks the schedule: `knowledge` (13,616,100, the whole reserve in the first year from `MINING_START`,
which must be the opening day) or `utility` (255,717,000, 369 years).

The script deploys and prints the next steps; it moves no DRIVE. Mainnet needs an external audit first.

Deploy it twice, once per vault: the same script and contract, with `MINING_VAULT` and `MINING_RESERVE_DRIVE` set for each
vault (the schedule and the reserve differ; the other arguments can be the same).

The testnet vaults are recorded as `utilityMining` and `knowledgeMining` in the records of `packages/contracts/deployments/`
(see the table above), all on Base Sepolia. There is no mainnet deployment.
