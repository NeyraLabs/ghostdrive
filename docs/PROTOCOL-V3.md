# DRIVE 369 Storage Protocol v3 — "Ciphertext-addressed IPFS"

Status: implemented in `packages/protocol/src` (`@ghostdrive/protocol`, strict TypeScript, tested). Supersedes Ghostdrive 2.0.

## 1. Goals

1. **Every block on the wire is a standard IPFS block.** Peers, gateways, Pinata, Filecoin deals, Helia —
   anything that speaks IPFS can store, serve and verify our data without knowing it is ours.
2. **Nobody but key holders learns anything.** Not the bytes, not the file name, not the mime type, not the
   chunk count of a file (only block sizes are visible, as in any CAS).
3. **Verifiable by strangers.** Any node holding a block can prove it; any node can verify a proof. No keys.
4. **Deduplication survives encryption** inside one user's namespace.
5. **Sharing is a capability, not an ACL.** A read-cap is `cid + key`; hand it to someone and they can read.

## 2. Identifiers

- Blocks are **CIDv1, codec `raw` (0x55), multihash `sha2-256` (0x12, 32 bytes), multibase `base32` (prefix
  `b`)** — i.e. `bafkrei…`. Encoding is implemented in `cid.ts` with no external dependency and tested against
  the known vector for the empty block (`bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku`).
- Max block size is **256 KiB** (`chunker.ts`: min 32 KiB, target 128 KiB, max 256 KiB − 28 bytes of plaintext, so the
  encrypted block with its 12-byte IV and 16-byte tag is at most exactly 256 KiB). This is the kubo
  default leaf size, so `ipfs add --cid-version 1 --raw-leaves <block>` (and Pinata with
  `cidVersion: 1`) produces exactly our CID for every block. No DAG-PB wrapper is ever involved.
- The **plaintext hash** (SHA-256 of the whole file) lives only inside the encrypted manifest.

## 3. Chunking

Gear-hash content-defined chunking (FastCDC-style normalization) with a gear table generated from a fixed
xorshift seed, so boundaries are reproducible across implementations and languages. Chunking happens on
**plaintext**, so an insertion in the middle of a file only changes the chunks around the edit.

## 4. Keys

```
root = 32 random bytes, kept as a 24-word BIP-39 recovery phrase
       (legacy vaults only: a wallet signature over "DRIVE 369 Vault v3 …")
  └─ HKDF-SHA256(ikm = root, salt = "drive369/v3/root-salt", info = label)
       ├─ wrapKey   info "drive369/v3/wrap"   AES-GCM-256, non-extractable; can wrap per-file keys (unused)
       ├─ indexKey  info "drive369/v3/index"  AES-GCM-256, encrypts the local vault index
       └─ convKey   info "drive369/v3/conv"   HMAC-SHA256, per-user convergent secret
per file:
  K (32 bytes) = random                              (policy "random", default: equal bytes share no CID)
               = HMAC(convKey, sha256(plaintext))     (policy "convergent", opt-in: dedup across one owner's copies)
  encKey = HKDF(K, salt = "drive369/v3/file", info = "enc")  AES-GCM-256
  ivKey  = HKDF(K, salt = "drive369/v3/file", info = "iv")   HMAC-SHA256
  IV     = HMAC(ivKey, aad ‖ sha256(plaintext to seal))[0..12)   (aad as in section 5)
```

The exact derivations, with values to test against, are in `docs/test-vectors/README.md`.

- Convergent policy ⇒ same file, same user ⇒ identical K, identical IVs ⇒ **identical ciphertext blocks**
  ⇒ dedup across files, devices and re-uploads. Different users ⇒ different convKey ⇒ no cross-user
  dedup and no "confirmation of file" attack. A global convergent salt can be added later as an opt-in
  policy for public datasets.
- IV derivation from the chunk hash means equal plaintext chunks under the same K get the same (key, IV,
  plaintext) triple, which yields the same ciphertext and is the intended dedup; (key, IV) is never reused
  with *different* plaintext, so AES-GCM's nonce rule holds.
- K travels in the read-cap. At rest the local index keeps the read-cap in a record sealed under `indexKey` (AES-GCM, aad
  `drive369/v3/sealed/vault-index/v2/<keyId>:<cid>`), and the `files:v1` document keeps it under that document's key.
  `KeyRing.wrap` (AES-GCM under `wrapKey`, aad `drive369/v3/wrap`) exists, but nothing in this repository calls it.

## 5. Objects

```
block      = raw bytes ≤ 256 KiB                           cid = CIDv1(raw, sha256(bytes))
chunkBlock = IV ‖ AES-GCM(encKey, IV, pad(chunk_i), aad = "drive369/v3/chunk-padded")      (written today)
             pad(c) = c ‖ 0x80 ‖ 0x00…, up to the Padmé size class of len(c)+1, at most the block limit
           = IV ‖ AES-GCM(encKey, IV, chunk_i, aad = "drive369/v3/chunk")                   (earlier form, still read;
             also written for a chunk already at the block limit)
             a reader tries the padded aad first, then the unpadded one
manifest   = canonical JSON {
               v: 3, type: "file", name, mime, size,
               plaintextHash: hex,
               chunks: [{ cid, size }],                     (ciphertext CIDs)
               chunking: { algo: "gear-cdc-v1", min, avg, max },
               enc: { algo: "AES-256-GCM", policy }
             }
manifestBlock = IV ‖ AES-GCM(encKey, HMAC(ivKey, aad ‖ sha256(manifestJSON))[0..12), manifestJSON,
                             aad = "drive369/v3/manifest")
listBlock  = IV ‖ AES-GCM(encKey, IV, canonicalJSON([chunkRef…]), aad = "drive369/v3/list")
             used when a file has more than 2000 chunks: the manifest then carries
             lists: [{ cid, count }] and chunks: [] (two levels ≈ 500 GB per file)
readCap    = "drive369:v3:<manifestCID>:<base64url(K)>"
```

Nothing visible to a storage node links a manifest block to its chunk blocks. Directories are planned as manifests of
type `"dir"` whose entries carry child read-caps (encrypted, so the tree is private); they are not implemented yet (see the roadmap, item 3).

## 5a. Protocol v3.1: per-chunk convergent keys (2026-10-14)

Measurement showed that deriving one key per *file* defeats deduplication between versions:
a one-byte edit changes the file hash, hence the key, hence every ciphertext block. Since v3.1, under the
convergent policy each chunk is encrypted under its own key

```
k_i = HMAC(convKey, "chunk:" ‖ SHA-256(chunk_i))     (KeyRing.chunkKey)
```

and the manifest stores `k` (base64url) in each chunk reference. Identical chunks of one user produce identical
blocks across files and versions; different users still share nothing. The manifest is encrypted with the file
key, so the per-chunk keys are as private as the file. Manifests without `k` (v3.0, and the random policy) are
read with the file key as before.

## 6. Verification

- `VerifyingBlockstore` recomputes the CID on every `put` and every `get`. A wrong byte anywhere is detected
  before decryption, so a malicious peer cannot cause a GCM failure to be mistaken for a transport error.
- After decryption, the whole file is hashed and compared to `plaintextHash`. Two independent checks: block
  integrity (public) and content integrity (private).

## 7. Proof of storage (public)

```
challenge = { cid, nonce (16 random bytes), offset, length }
answer    = sha256( block[offset, offset+length) ‖ nonce )
```
Any holder answers; any verifier holding the block checks. Because blocks are ciphertext, this works for
pinning services, relays and strangers, which is what makes a paid storage market auditable.

## 8. Transports (all pluggable `Blockstore`s)

- `MemoryBlockstore` (tests), `IndexedDBBlockstore` (browser, DB `drive369_v3`).
- `GatewayBlockstore` (read-only): `GET https://<gw>/ipfs/<cid>?format=raw` with `Accept:
  application/vnd.ipld.raw`, verified. Default gateways: `w3s.link`, `ipfs.io`, `dweb.link`, `cloudflare-ipfs.com`.
- A pinning relay (not in this repository) is authenticated, verifies `sha256(bytes) == cid` server-side, pins to a
  pinning service with `cidVersion: 1`, and refuses if the returned CID differs. A compromised pinning service therefore cannot
  substitute content.
- `@ghostdrive/node` (done): libp2p TCP + Noise + Yamux, Kademlia DHT on `/ghostdrive/kad/1.0.0`, block exchange on
  `/ghostdrive/block/1.1.0` (want-lists of up to 64 CIDs per stream, answered in order; `1.0.0` one block per stream is
  still served and used for older peers; the requester verifies every block), readers re-provide.
- Presence (2026-10-16): `/ghostdrive/rendezvous/1.0.0`. A device registers `{ key, sealed announcement, addresses }`
  with any node it is connected to and asks who else is under the key; the key is the same secret daily digest the
  DHT uses and the announcement is ciphertext, so the node learns only that two peers share a key. Devices poll every
  5 s (`DocSync.presence`), so a second device is met in seconds without a DHT walk and a change announced into the
  table reaches a device that cannot be dialled. Entries live 10 minutes; a node keeps at most 20k keys, 32 entries
  per key, 8 keys per peer.
- `@ghostdrive/swarm`: the same block exchange from a browser page over WebSockets and WebRTC through a relay.

## 9. What this fixes vs Ghostdrive 2.0

| Ghostdrive 2.0 | v3 |
|---|---|
| CID = sha256(plaintext) with `gdrive_` prefix, not IPFS | Real CIDv1 raw; byte-identical with kubo/Pinata |
| Peers serve ciphertext, requester verifies against plaintext CID → fails | Peers serve ciphertext, CID is of ciphertext → verifies |
| Root "Merkle" check never touches chunk bytes | Every block verified on put and get, plus plaintext hash |
| Legacy key from public wallet address | HKDF of a random 32-byte root (24-word phrase); signature roots only for legacy v3 vaults; the 2.0 address key is not supported |
| Name/mime/size announced in clear | Manifest encrypted; blocks are opaque |
| Proof-of-storage verifiable by owner only | Verifiable by anyone holding the block |
| Random IV ⇒ no dedup of encrypted data | Deterministic IV per (K, chunk) ⇒ dedup inside user namespace |
| Pinned via dag-pb CIDv0 → unmatched CIDs | Blocks ≤ 256 KiB, cidVersion 1 → identical CIDs |

## 10. Roadmap

1. Erasure coding (Reed–Solomon k=10, m=4): implemented in `packages/protocol/src/erasure.ts` and used for pins by the node's shard keeper (`packages/node/src/replacement.ts`); not part of the manifest format.
2. Sharing: recipient publishes P-256 ECDH key signed by wallet; sender wraps K with ECDH+HKDF (`crypto.ts`
   already has `sealForRecipient` / `openFromSender`).
3. Directory manifests (type "dir"). Encrypted CRDT file metadata already exists as `files:v1` (`filesDoc.ts`, `docstore.ts`).
4. Storage market: implemented in `packages/contracts` (StorageEscrow, ProviderRegistry), deployed on Base Sepolia only.
