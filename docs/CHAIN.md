# Chain, minimal: GhostNames on Base and the Snapshot space

What the chain does for Ghostdrive in 2026, and nothing more: a name registry so `@alias` resolves from any public
RPC, and a Snapshot space for votes. Escrow and the storage market stay on test contracts
(`packages/contracts/README.md`). Everything here is an owner
action: the wallet that signs is the owner's.

## 1. GhostNames

`packages/contracts/contracts/GhostNames.sol`: alias → Ghost ID and back. No constructor arguments, no owner, no
upgrade path; first claim of a name wins, the registering wallet controls it.

**Front-running: closed on-chain by commit–reveal.** A registration is two transactions. `commit(c)`
stores `c = keccak256(abi.encode(chainid, contract, keccak256(name), ghostId, owner, salt))`, which hides the name;
`register(name, ghostId, recordHash, ghostSig, salt)` reveals it from the wallet `c` names, at least
`MIN_COMMIT_AGE` (60 s) and at most `MAX_COMMIT_AGE` (1 day) later. A copied reveal from another wallet has no
commit (`NoCommit`); a commit made after seeing the reveal is too new (`CommitTooNew`); a commit is spent by its
reveal, so a replay finds nothing; an unused commit expires and may be made again. Registration stays free, so there
is no deposit to refund. A client runs both steps (about a minute) and should keep the salt in memory only.

**Look-alikes.** On-chain names are ASCII `[a-z0-9_]`, so letters from other scripts never reach the chain; a client
should fold full-width input with NFKC and refuse Cyrillic/Greek look-alikes before it asks a wallet. Within ASCII, `skeleton(name)` folds the TR39 confusables of the alphabet in two
passes (one character: `0`→`o`, `1`→`l`, `_` dropped; then pairs: `rn`→`m`, `vv`→`w`, `cl`→`d`), and `register`
refuses a name whose skeleton belongs to another registered name (`LooksLikeTaken`): `rnike`, `mi_ke` and `mike` are one
name, and so are `m1ke` and `mlke`. `lookalikeOf(name)` says which. `i`/`l` are not folded: TR39 does not, and doing so would make
many honest names collide. A client can apply the same skeleton to its own reserved list (`adrnin`, `supp0rt`).

**Still a claim, not a proof.** The EVM does not verify Ed25519 cheaply, so the contract stores the Ghost ID
signature and readers verify it: a wallet can still register a free name with a signature that does not
verify. Readers ignore such a record, but the name stays taken until it is released. Use the alias record (`recordHash`, signed by the Ghost ID) off-chain and
never trust `nameOf(ghostId)` alone.

**A stolen wallet cannot take a name quickly or quietly.**

- Transfer, re-point to another Ghost ID and release are proposed (`proposeTransfer`, `proposeRepoint`,
  `proposeRelease`), wait `CHANGE_DELAY` (7 days) and are then run with `execute`; the owner can `cancel` meanwhile.
  One change is pending at a time (`pendingOf`). Updating the relay record under the same Ghost ID (`setRecord`)
  stays instant; a different Ghost ID there reverts `NeedsProposal`.
- A guardian is a recovery wallet the person names in advance. A name with no guardian gets one in the registration
  itself (`registerWithGuardian`) or by a proposal that waits 30 days (`GUARDIAN_DELAY`); there is no other way, so a
  wallet stolen later cannot install one quickly. (An existing guardian may approve a change of guardian at once.) A release also clears it (`GuardianSet` with the zero address). It
  can cancel any pending change, approve the owner's change so it runs at once, or propose a recovery to a new owner
  (`proposeRecovery`) that runs after 30 days unless the owner cancels it. A transfer clears the guardian.
- The guardian can freeze a name (`freeze`, `unfreeze`). Freezing drops the owner wallet's pending change (a pending
  recovery stays) and, until unfrozen, the owner wallet cannot `setRecord`, propose anything or execute anything
  (`NameFrozen`); it can still `cancel`, so it can veto a recovery. The guardian's recovery works while frozen, and the
  new owner starts unfrozen. This ends the risk of losing the name to a missed seven-day window: with a stolen owner
  wallet the guardian freezes once instead of cancelling inside every window. It does not end the stalemate: a frozen
  name stays frozen until the guardian unfreezes it or its recovery runs without being vetoed.
- `seqOf(nameHash)` counts every change to a name and is never reset, not even by a release, so a client can pin it
  and notice that something changed.
- A name never expires: no renewal, nothing lapses with time.
- If the owner wallet and the guardian are both held by a thief, the name is lost; if only one is, it can be frozen,
  not taken.

Tests: `npx hardhat test nodejs test/GhostNames.ts` (45 passing).

### Secrets, once

```sh
cd packages/contracts
npx hardhat keystore set BASE_RPC_URL            # e.g. https://mainnet.base.org, or your own provider's URL
npx hardhat keystore set BASE_SEPOLIA_RPC_URL    # https://sepolia.base.org
npx hardhat keystore set BASE_DEPLOYER_KEY       # a wallet with a little ETH on Base; used for this deploy only
npx hardhat keystore set ETHERSCAN_API_KEY       # for verification on Basescan (Blockscout needs none)
```

The keystore is encrypted on disk; `hardhat.config.ts` reads these with `configVariable`, only when a task uses
that network. Nothing is written to the repository.

### Rehearse, then deploy

```sh
cd packages/contracts
npx hardhat run ./scripts/deploy-ghostnames.ts --network baseSepolia
npx hardhat run ./scripts/deploy-ghostnames.ts --network base
npx hardhat verify --network base <address>
GHOST_NAMES_ADDRESS=<address> npx hardhat run ./scripts/check-ghostnames.ts --network base -- alice
```

The deploy script prints the address, reads `available("ghostdrive")` from it as proof, and lists the next steps.
The fee is about 0.0005 ETH on Base.

### Using the address

The deploy script prints the address. A client takes it from its own configuration; with it a client registers
aliases on Base through the connected wallet, and messages to `@name` resolve through any public RPC with no wallet.
Clients are not part of this repository.

### Record

| Network | Address | Block | Date | By |
|---|---|---|---|---|
| Base Sepolia | — | — | — | — |
| Base | — | — | — | — |

Fill this table from the script's output. A second deployment would be a second registry; nobody wants that.

## 2. The Snapshot space

A client can read proposals and votes from a Snapshot space (for example `drive369.eth`). Creating the space is a web
flow at snapshot.box with the owner's wallet (docs: https://docs.snapshot.box/user-guides/spaces/create): an ENS name
on mainnet or a Snapshot-managed name, DRIVE on Base as the voting strategy (`erc20-balance-of`, network 8453, the
DRIVE address), and a 48-hour voting window.

## 3. Not now

Escrow and ProviderRegistry on mainnet (not externally audited; `contracts/vendor/bls-solidity` is in scope first),
emission, the mining distributor. The escrow and the registry are deployed on Base Sepolia only (the `escrow` and
`registry` entries of the records in `packages/contracts/deployments/`) and use the same `baseSepolia` network entry.

## The testnet faucet

The one-click faucet (protocol `faucet.ts`, relay in node `faucet.ts`, contract `TestDriveFaucetV2`) drips test DRIVE
once a day per wallet and per Ghost ID. The live deployment is on the **DRIVE 369 testnet (chain 6290369)**: faucet
`0xB8019A743071225cFeC6856B33c7C775F949457A`, 36.9 test DRIVE a claim, relay at `https://relay.ghostdrive.com/faucet/`
(`GET /faucet/status?wallet=0x…`, `POST /faucet/claim`). Test tokens have no value and never count toward rewards.

A claim is two signatures: the wallet's EIP-712 `Claim(to, chain, nonce, deadline)` and the Ghost ID's
`faucet_request` naming the wallet and the chain. The EIP-712 domain is the faucet's name, version and address only —
no chainId — so the claim itself names its chain, and the contract refuses a claim made for another one
(`WrongChain`). A client reads the chain, the faucet address and its claim nonce from `/faucet/status` and signs for
that chain; it does not assume one. The relay serves the testnet its RPC reports (`GHOSTDRIVE_FAUCET_RPC`) and refuses
mainnets, as the contract does. `packages/contracts/scripts/deploy-faucet-v2.ts` deploys the faucet on any testnet the
same way.

## Ghost names on the testnet

Testnet first: Ghost names are minted on **Base Sepolia**, free (the wallet pays only the Sepolia fee). Clients keep one name per Ghost ID; the contract does not enforce it (a later registration re-points `nameOf`),
5–32 characters (a client's minimum; the contract itself accepts 3+). A client reads the chain and address from its own
configuration; the address is empty until the owner runs
`npx hardhat run ./scripts/deploy-ghostnames.ts --network baseSepolia` (from `packages/contracts`), and until then a
client should mint nothing. A client should check names before a wallet is asked: alphabet, length, a reserved list
(project words, roles, best-known brands), offensive words and the network's safety rules. The GhostNames contract has no fee, no auction and no admin (it is not deployed yet, see the Record table); a different pricing would need a new contract.
