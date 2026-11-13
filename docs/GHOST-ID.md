# Ghost ID and aliases

A person on the Ghostdrive network is a key, not an account. The **Ghost ID** is the public half of an Ed25519
key derived from the vault root, so it is the same on every device that opens the vault, it travels with the
24 recovery words, and no server issues or stores it.

```
vault root ─HKDF("drive369/v3/identity")─► 32-byte seed ─► Ed25519 key
Ghost ID  = base32(public key)         52 characters, lowercase, case-insensitive, QR friendly
short     = first 8 characters          to recognise, never to verify
QR        = ghostdrive://id/<ghost id>
```

Code: `packages/protocol/src/identity.ts` (`KeyRing.identity()`, `Identity.sign`, `verifySignature`, device
records, alias rules). The identity document and the clients that read it are not in this repository.

## The identity document

`identity:v1` in the vault (encrypted, synced between the person's devices, moved with the vault on rekey):

| Field | Meaning |
|---|---|
| `alias` | the reserved `@name` (local until registered) |
| `aliasTx` | transaction hash of the on-chain registration |
| `devices[deviceId]` | `{ deviceId, name, peerId?, added, sig }`, signed by the Ghost ID key |

A client registers each device when the vault opens (a name and, when the swarm is up, its libp2p peer id). A client
can list them, mark a device valid only when its signature verifies against the Ghost ID, and let the person remove
a device record.

## Aliases

`@name`: 3–32 characters, lowercase letters, digits and underscore, starting with a letter. Two stages:

1. **Reserved** in the vault. Shown as `@name` by a client. Resolvable only by people who
   already have the Ghost ID.
2. **Registered on Base** in `GhostNames.sol` (`packages/contracts`): `commit(c)`, then `register(name, ghostId, recordHash, ghostSig, salt)` (commit and reveal, with the Ghost ID's
   signature; `docs/CHAIN.md`).
   First claim wins; the registering wallet owns the name and can update the record hash, point the name at
   a new Ghost ID (key rotation), transfer or release it. `resolve(name)` and `nameOf(ghostId)` answer lookups
   from any public Base RPC with no wallet. Registration is free; the chain fee is the only cost. This is the
   wallet's first real use for most people, which is the point: the alias is the on-ramp to the wallet.

The record hash commits to the alias record (`aliasRecordHash` in protocol): the Ghost ID plus the relay hints
and node peer ids a sender needs. The record itself travels in the swarm; the chain only proves which
record is current.

Deployment: `docs/CHAIN.md` (keystore, `packages/contracts/scripts/deploy-ghostnames.ts` on Base Sepolia then Base, verify, and the address a client is configured with). Until then a client can only reserve the alias locally.

## Messages

A message is an envelope: the body sealed to the recipient's **mailbox key** (derived from the vault root, so every
device of the person can open it) and signed by the sender's Ghost ID key. Relays and nodes only ever hold
ciphertext. `packages/protocol/src/messages.ts`: `KeyRing.mailbox()`, `sealMessage`, `openMessage`,
`verifyEnvelope`, and the signed **identity record** (Ghost ID, mailbox key, alias claim, reach hints).

**Post-quantum by default (envelope v2).** The mailbox key is an **X-Wing** public key: X25519 + ML-KEM-768
(draft-connolly-cfrg-xwing-kem, `@noble/post-quantum`). A message, and any file capability shared in it, stays private
unless both X25519 and ML-KEM-768 are broken. That matters for "record now, decrypt later": ciphertext a relay
keeps today cannot be opened by a future quantum computer.

```
v2  (kem, shared) = X-Wing.Encapsulate(boxKey)
    key = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg-pq")   AES-256-GCM
    aad = UTF-8 "v2|" to "|" from "|" kem "|" id
    ct  = AES-GCM(key, iv, body JSON, aad)
    sig = Ed25519(sender, aad ‖ base32decode(iv) ‖ base32decode(ct))
    envelope = { v: 2, id, to, from, kem, iv, ct, sig }
v1  shared = X25519(ephemeral, mailbox)
    key = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg")      AES-256-GCM
    aad = UTF-8 to "|" from "|" eph "|" id
    ct  = AES-GCM(key, iv, body JSON, aad)
    sig = Ed25519(sender, aad ‖ base32decode(iv) ‖ base32decode(ct))
    envelope = { v: 1, id, to, from, eph, iv, ct, sig }
```

X-Wing seed = SHA-256("drive369/v3/mailbox-xwing" ‖ box seed). `sealMessage` picks the version from the key: a
1216-byte X-Wing key seals v2, and a 32-byte X25519 key (a contact saved before v2) still seals v1. Every mailbox
opens both versions. The X-Wing key is 1216 bytes (1946 base32 characters): a contact card or QR code that carries it
is denser than before. Known-answer values are in `docs/test-vectors/protocol-v3.json` → `mailbox`.

**Finding someone.** Whoever receives for a Ghost ID (the person's node, their open devices) provides the id's
rendezvous CID in the DHT and answers `/ghostdrive/identity/1.0.0` with the signed record. A sender finds those
providers, fetches the record if it still needs the mailbox key, and hands the envelope over
`/ghostdrive/message/1.0.0` (`packages/swarm/src/messaging.ts`, `Messenger`).

**The node is the mailbox.** It receives for the owner into `<repo>/mail/inbox` (ciphertext), serves
`GET /v1/inbox` and `DELETE /v1/inbox/<id>` to a client, and sends from `<repo>/mail/outbox`: `POST /v1/send`
with an envelope the client sealed, plus `at` for a scheduled message. The outbox keeps trying for a week with
backoff while the addressee is offline, and survives restarts. CLI: `ghostdrive id`, `alias <name>`, `inbox`,
`send <ghostId> <text> [--at +2h]`, `POST /v1/lookup`.

**In a client.** A client remembers a person (`contacts:v1`) and seals and sends through the node when one is
configured (delivered, queued, or scheduled), or straight from the browser peer when the vault is on the swarm.
Incoming messages are collected from the node and opened with the vault's mailbox key.

## What comes next

Attachments as capabilities inside the body (the field exists).
