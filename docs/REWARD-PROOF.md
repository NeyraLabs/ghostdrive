# Reward batch proof

The circuit, the prover session and the pinned key are not in this repository, so what follows about the circuit is
stated, not checkable here. What is published is the allocation the proof checks (`packages/protocol/src/ledger.ts`,
`miningEpoch.ts`) and the vaults that store the proof's hash (`packages/contracts/contracts/MiningVault.sol`,
`MiningVaultV4.sol`: the `proofHash` of each root).

The shadow ledger (`packages/protocol/src/ledger.ts`) computes an epoch's allocation off-chain. This proof lets
anyone check that allocation against its public commitments without learning which contribution got what.

## What a closed batch proof shows

Public: the eligible root (leaves `Poseidon(commitment, weight)`), the budget, the total weight, the nullifier root
after the batch, the number of allocations and a Poseidon fold of `(commitment, amount)`.

1. Every paid contribution is in the eligible set **with the weight committed for it**.
2. None was paid before, in this epoch or an earlier one: its nullifier `Poseidon(domain, commitment)` was absent
   from the nullifier map the previous epoch left, and is set now. The map root carries from epoch to epoch.
3. Budgets and amounts are in wei and range-checked to 128 bits (the utility vault's first day is about 1.3 · 10^22 wei,
   past 64 bits). Each amount is its proportional share within rounding: `(amount − 1)·W ≤ B·w < (amount + 1)·W`, the band a
   largest-remainder split stays inside.
4. The batch allocates exactly the budget and uses every unit of committed weight (`close`).

## What it does not show

- That the weights are right. They come from the curator and the E5 evaluation, whose receipts are checked off
  the circuit (`verifyReceiptChain`, `verifyBatch`; the evaluation checks are not published here), from operators on the
  pinned list. From
  day 30 the weights in the proof are the capped weights (shares of 2^40, `cappedWeights`): the circuit proves the
  split of those weights, and anyone checks the cap by recomputing them from the raw scores and payout accounts.
  The circuit did not change for the per-account cap, so the pinned key stays.
- Which remainder got the extra unit of a largest-remainder split.
- Anything about who the contributors are. A commitment is a pseudonym; payout paths are a separate question.

Re-pinning the key after a circuit or o1js change, and checking a published batch against the pinned key, are done with
the circuit's tooling, which is not in this repository.

## Not done yet

- The proof is checked off-chain: the vault stores its hash and nothing verifies it on chain. A claim protocol with a
  separate claim secret and a per-epoch nullifier is the next step, and it needs the payout asset decided by governance
  first.
