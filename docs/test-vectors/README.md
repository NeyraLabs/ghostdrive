# Protocol v3 test vectors

`protocol-v3.json` holds known-answer vectors for Ghostdrive protocol v3. Use them to check that another
implementation derives the same keys, blocks, CIDs, recovery phrases and storage-proof challenges. The values come
from `packages/protocol/src/__tests__/vectors.test.ts`, and that test fails whenever the TypeScript implementation drifts from this file.

The key id, keys, IV, AES-GCM block and CID were also re-derived from the formulas below by two separate programs,
neither of which shares code with the protocol package:
- a Python script (`hmac`/`hashlib`) for HKDF, HMAC and the CID;
- Node's `crypto` AES-256-GCM for the block.

## Derivations

Inputs written `pattern(len, seed, step)` are the bytes `(seed + i·step) mod 256` for `i = 0 … len-1`.
HKDF is RFC 5869 with SHA-256. HMAC is HMAC-SHA-256. Strings are UTF-8.

**Key ring from a vault root**:

| Value | Derivation |
|---|---|
| `keyId` | `HKDF(ikm = root, salt = "drive369/v3/root-salt", info = "drive369/v3/keyid", L = 8)`, hex |
| `convKey` | `HKDF(root, "drive369/v3/root-salt", "drive369/v3/conv", 32)` |
| convergent file key | `HMAC(convKey, SHA-256(plaintext))` |
| chunk key | `HMAC(convKey, "chunk:" ‖ SHA-256(chunk))` |
| recovery phrase | BIP-39 English mnemonic of the 32-byte root (24 words) |

**Content cipher for a file key `K`**:

| Value | Derivation |
|---|---|
| `encKey` | `HKDF(K, salt = "drive369/v3/file", info = "enc", 32)`, used as an AES-256-GCM key |
| `ivKey` | `HKDF(K, "drive369/v3/file", "iv", 32)` |
| chunk IV | `HMAC(ivKey, "drive369/v3/chunk" ‖ SHA-256(chunk))[0..12)` |
| block | `IV ‖ AES-256-GCM(encKey, IV, chunk, aad = "drive369/v3/chunk")`, ciphertext followed by the 16-byte tag |
| CID | CIDv1, raw codec (0x55), sha2-256 multihash of the block, base32 lower-case (`b…`) |

**Mailbox** (messages, `docs/GHOST-ID.md`):

| Value | Derivation |
|---|---|
| box seed | `HKDF(root, "drive369/v3/root-salt", "drive369/v3/box", 32)` |
| `x25519PublicKey` | X25519 public key of the box seed (envelope v1) |
| `xwingPublicKey` | X-Wing (X25519 + ML-KEM-768, draft-connolly-cfrg-xwing-kem) key pair from the seed `SHA-256("drive369/v3/mailbox-xwing" ‖ box seed)` (envelope v2) |
| `encapsulation` | X-Wing encapsulation to `xwingPublicKey` with the given 64 bytes of randomness: SHA-256 of the ciphertext and the shared secret |

The X-Wing values come from `@noble/post-quantum` 0.7.1 and have not been re-derived by a second implementation yet.

**Storage proof**:

| Value | Derivation |
|---|---|
| segments | Each block is split into 1024-byte segments; the last segment of each block is zero-padded |
| leaf | `SHA-256(0x00 ‖ segment)` |
| node | `SHA-256(0x01 ‖ left ‖ right)`; an odd last node is promoted unchanged |
| challenge `j` | `SHA-256(beacon ‖ uint256 dealId ‖ uint64 epoch ‖ uint8 j) mod segmentCount`, big-endian fields |
| beacon | With drand on, `SHA-256(drandSignature)` alone, no block hash (`StorageEscrow.beaconOf`, `mixBeacon` in `storageProof.ts`; see `packages/contracts/README.md`); with drand off (dev chains), the 32-byte hash of the epoch's start block. The vector's `beacon` is an input: it is a made-up 32-byte value, not derived from a signature |

## Regenerating

After an intentional protocol change, bump the protocol version and run:

```sh
cd packages/protocol && UPDATE_VECTORS=1 npx vitest run vectors.test.ts
```

Never regenerate this file to make a failing test pass. A changed vector means stored data from earlier versions
would no longer decrypt.
