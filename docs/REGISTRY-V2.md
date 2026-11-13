# Golden registry v2

Code in this repository: `packages/contracts/contracts/RegistryAnchor.sol` (the anchor) and its tests. The circuit, the
proving toolkit and the light client are not published here, so this document says what the anchor enforces and what a
checkpoint is stated to prove, and nothing about their code.

## What a checkpoint proves

For the whole history since genesis, with one constant-size recursive proof:

1. Every entry has a LEAN score between 85 and 100. The score is a private input: the proof shows it passed, it does
   not publish it.
2. Every entry's evidence level is at least the declared threshold `minLevel` (E2 by default) and at most E6. The
   threshold is fixed for the history in the public state, like the committee.
3. At least 2 of the 3 committee evaluators signed `(domain, entryHash, score, level)` with Schnorr signatures on the
   Pasta curve. The committee is fixed by its hash in the public state.
4. `head` is the Poseidon fold `head_i = Poseidon(head_{i−1}, entryHash_i, level_i)`, `count` the number of entries.
5. The history passes through the previous checkpoint (`baseHead`, `baseCount`).

A light client trusts only the pinned verification key, checks the proof hash against the Base anchor, the public
input, and the committee hash. The anchor stores `vkHash` and `committeeHash`; the pinned key itself is not published here.

## What the Base anchor does

`RegistryAnchor.publish(head, count, baseHead, baseCount, proofHash, signatures)` is called by an allowed publisher and
anchors a checkpoint only if all of these hold:

- its base (`baseHead`, `baseCount`) equals the latest anchored checkpoint (zero for the first), so the anchored
  history is append-only and ordered;
- `count` grows, by at most `MAX_COUNT_STEP` (2³²);
- `proofHash` is not zero, and at least `threshold` distinct members of the signer committee (EVM keys, at most 16)
  signed the checkpoint as an EIP-712 `Checkpoint` message (`digest`);
- `publisherThreshold` distinct publishers have published the same arguments (`checkpointId`): each call before that
  only records an endorsement, so one prover alone cannot anchor a checkpoint when the threshold is above one.

The anchored checkpoint carries the block number and timestamp of the call, which is what a timestamped, ordered
history needs. The contract stores the proof hash (SHA-256 of the proof JSON); the proof itself can live anywhere
(IPFS, any server) because clients check it against the hash. An admin (two-step handover) sets publishers, the
signer committee and `publisherThreshold`.

## Deployments

The six-argument `RegistryAnchor(vkHash, committeeHash, signers, threshold, publisherThreshold, admin)` is deployed on Base
Sepolia by suites v5 and v6 (`deployments/84532-v5.json`, `84532-v6.json`). Suites v3 and v4 (`84532-v3.json`,
`84532-v4.json`) record an earlier version of the contract with five constructor arguments: no admin argument, the deployer was the admin. All four have a
signer threshold of 2 and a publisher threshold of 2. The `vkHash` and `committeeHash` in
those records equal the ones in `test/fixtures/registry-v2-checkpoints.json`. It is not deployed on Base mainnet.

## Runbook

```sh
cd packages/contracts && npm test               # RegistryAnchor + StorageEscrow on the Hardhat EVM
```

The contract tests read the real checkpoints and proofs in `packages/contracts/test/fixtures/registry-v2-checkpoints.json`.
Recomputing the pinned keys or refreshing that fixture needs the circuit, which is not in this repository.

## Light client (not in this repository)

A light client works against an anchor address it is given. It:

1. rejects an anchor whose `vkHash` differs from the pinned v2 key (someone else's deployment);
2. checks the anchored list is one append-only chain;
3. fetches the latest proof **by content address**: `proofHash` is SHA-256 of the proof JSON, which is exactly
   the digest of a raw IPFS block, so the proof's CID follows from the anchor and any gateway or peer can serve
   it without being trusted;
4. checks the proof's public input against the anchored head/count/base and committee, then verifies the SNARK
   against the pinned key.

## Publishing a checkpoint

A checkpoint is published in two steps, with a prover (not in this repository):

1. make the proof available: pin the proof as a raw block (its CID follows from `proofHash`) on a Ghostdrive node;
2. call `RegistryAnchor.publish(head, count, baseHead, baseCount, proofHash, signatures)` from each allowed publisher
   until `publisherThreshold` of them have.

## Not done yet

- **Mainnet.** Deploy `RegistryAnchor` on Base with the DAO multisig as admin, after the committee of three evaluators
  is chosen and their keys are kept off any server.
- **Committee rotation.** A new committee currently means a new genesis; a rotation method can come later.
