/**
 * Key hierarchy and content cipher for protocol v3. WebCrypto only (browser + Node ≥ 20).
 *
 *   vault root (32 random bytes: recovery.ts; legacy vaults only: a wallet signature) ─HKDF─► key ring
 *     ├─ wrapKey  (AES-GCM-256, non-extractable)  can wrap per-file keys (unused)
 *     ├─ indexKey (AES-GCM-256, non-extractable)  seals local vault index entries
 *     └─ convKey  (HMAC-SHA256)                   per-user convergent secret
 *   per file: K (32 bytes) → encKey = HKDF(K,"enc") (AES-GCM) · ivKey = HKDF(K,"iv") (HMAC)
 *             IV = HMAC(ivKey, aad ‖ sha256(plaintext to seal))[0..12)
 *
 * Deterministic IVs are what make encrypted deduplication possible: the same (K, plaintext chunk)
 * always yields the same block, and (key, IV) is never reused with *different* plaintext.
 */

import { bytesEqual, fromHex, sha256, toHex } from './cid.js';
import { Identity } from './identity.js';
import { Mailbox } from './messages.js';
import { MIN_DOC_BUCKET, padPayload, paddedWrites, unpadPayload } from './padding.js';

const te = new TextEncoder();
const td = new TextDecoder();

export const PROTOCOL_DOMAIN = 'drive369/v3';
export const VAULT_SIGN_MESSAGE =
  'DRIVE 369 Vault v3\n\nSign to derive your storage keys.\nThis signature never leaves your device and is not used for login.\n\nDomain: drive369/v3';

export const IV_LENGTH = 12;
export const KEY_LENGTH = 32;

const AAD_CHUNK = te.encode(`${PROTOCOL_DOMAIN}/chunk`);
/** A chunk padded to its size class (`padChunk`): the AAD tells a reader which form a block is, so v1 blocks still read. */
const AAD_CHUNK_PADDED = te.encode(`${PROTOCOL_DOMAIN}/chunk-padded`);
const AAD_MANIFEST = te.encode(`${PROTOCOL_DOMAIN}/manifest`);
const AAD_LIST = te.encode(`${PROTOCOL_DOMAIN}/list`);
const AAD_WRAP = te.encode(`${PROTOCOL_DOMAIN}/wrap`);
const AAD_INDEX = te.encode(`${PROTOCOL_DOMAIN}/index`);
const AAD_SHARE = te.encode(`${PROTOCOL_DOMAIN}/share`);
const AAD_SEALED_BYTES = `${PROTOCOL_DOMAIN}/sealed/`;
const AAD_DOC = `${PROTOCOL_DOMAIN}/doc/`;
const AAD_SYNC = te.encode(`${PROTOCOL_DOMAIN}/doc-sync`);
const ROOT_SALT = te.encode(`${PROTOCOL_DOMAIN}/root-salt`);

export type KeyPolicy = 'convergent' | 'random';

export class CryptoError extends Error {
  override readonly name = 'CryptoError';
}

// ───────────────────────────── primitives ─────────────────────────────

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  // getRandomValues caps a single call at 65 536 bytes.
  for (let o = 0; o < length; o += 65_536) crypto.getRandomValues(out.subarray(o, Math.min(o + 65_536, length)));
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function base64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Only the spelling base64urlEncode writes: no padding, no other characters, the last character's pad bits zero. */
export function base64urlDecode(text: string): Uint8Array {
  const rest = text.length % 4;
  const pad = rest === 2 ? 15 : rest === 3 ? 3 : 0;
  if (rest === 1 || !/^[A-Za-z0-9_-]*$/.test(text) || (pad && (B64URL.indexOf(text.at(-1)!) & pad) !== 0)) throw new Error('not canonical base64url');
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hkdfMaterial(ikm: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

async function hkdfAesKey(material: CryptoKey, info: string, salt: Uint8Array = ROOT_SALT, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: te.encode(info) },
    material,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

async function hkdfHmacKey(material: CryptoKey, info: string, salt: Uint8Array = ROOT_SALT): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: te.encode(info) },
    material,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

async function hkdfBits(material: CryptoKey, info: string, bytes: number, salt: Uint8Array = ROOT_SALT): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: te.encode(info) },
    material,
    bytes * 8,
  ));
}

async function hmac(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data as BufferSource));
}

/** What aesGcmEncrypt adds to a plaintext: the IV in front and the 16-byte tag. */
const SEAL_OVERHEAD = IV_LENGTH + 16;

/** The payload of an opened plaintext, padded or from before padding; a malformed padding fails like a bad tag. */
function unpadSealed(plain: Uint8Array): Uint8Array {
  try { return unpadPayload(plain); } catch { throw new CryptoError('bad padding in a sealed block'); }
}

async function aesGcmEncrypt(key: CryptoKey, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    key,
    plaintext as BufferSource,
  );
  return concat(iv, new Uint8Array(ct));
}

async function aesGcmDecrypt(key: CryptoKey, block: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (block.length < IV_LENGTH + 16) throw new CryptoError('block too short');
  const iv = block.subarray(0, IV_LENGTH);
  const ct = block.subarray(IV_LENGTH);
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      ct as BufferSource,
    ));
  } catch {
    throw new CryptoError('authentication failed (wrong key or tampered block)');
  }
}

// ───────────────────────────── KeyRing (per wallet) ─────────────────────────────

export interface KeyRingState {
  /** Stable, non-secret identifier of this root (hex, 8 bytes). Lets a client tell which root wrapped a key. */
  readonly keyId: string;
}

export class KeyRing implements KeyRingState {
  private readonly docKeys = new Map<string, Promise<CryptoKey>>();

  private constructor(
    readonly keyId: string,
    private readonly wrapKey: CryptoKey,
    private readonly indexKey: CryptoKey,
    private readonly convKey: CryptoKey,
    /** HMAC root for per-document keys (Automerge documents). */
    private readonly docRoot: CryptoKey,
    /** AES-GCM key for the device-to-device sync channel of this user. */
    private readonly syncKey: CryptoKey,
    /** HMAC key for the secret DHT meeting point of this user's devices. */
    private readonly rendezvousKey: CryptoKey,
    /** Seed of the Ed25519 identity (Ghost ID); see identity.ts. */
    private readonly identitySeed: Uint8Array,
    /** Seed of the X25519 mailbox that receives messages; see messages.ts. */
    private readonly boxSeed: Uint8Array,
    /** HMAC root for the private network of this vault's devices (mesh.ts), one key per epoch. */
    private readonly meshRoot: CryptoKey,
    /** The vault's anonymous member ticket for the network's join counter (pulse.ts); used nowhere else. */
    private readonly pulseBytes: Uint8Array,
  ) {}

  /**
   * The same on every device of this vault and unlinkable to anything else it publishes (its own HKDF label), so
   * the network can count members once without learning who they are.
   */
  pulseTicket(): string { return toHex(this.pulseBytes); }

  /** The person's network identity, the same on every device of this vault. */
  identity(): Promise<Identity> { return Identity.fromSeed(this.identitySeed); }

  /** The mailbox every device of this vault can open. */
  mailbox(): Promise<Mailbox> { return Mailbox.fromSeed(this.boxSeed); }

  /**
   * Derive a key ring from a wallet signature (hex string or bytes) of {@link VAULT_SIGN_MESSAGE}.
   * The signature itself is never stored; it is only HKDF input.
   */
  static async fromSignature(signature: string | Uint8Array): Promise<KeyRing> {
    const sig = typeof signature === 'string' ? fromHex(signature) : signature;
    if (sig.length < 32) throw new CryptoError('signature too short');
    return KeyRing.fromRootMaterial(sig);
  }

  /** Derive a key ring from arbitrary high-entropy root material (e.g. a recovery seed). */
  static async fromRootMaterial(ikm: Uint8Array): Promise<KeyRing> {
    const material = await hkdfMaterial(ikm);
    const [wrapKey, indexKey, convKey, idBytes, docRoot, syncKey, rendezvousKey, identitySeed, boxSeed, meshRoot, pulseBytes] = await Promise.all([
      hkdfAesKey(material, `${PROTOCOL_DOMAIN}/wrap`),
      hkdfAesKey(material, `${PROTOCOL_DOMAIN}/index`),
      hkdfHmacKey(material, `${PROTOCOL_DOMAIN}/conv`),
      hkdfBits(material, `${PROTOCOL_DOMAIN}/keyid`, 8),
      hkdfHmacKey(material, `${PROTOCOL_DOMAIN}/doc-root`),
      hkdfAesKey(material, `${PROTOCOL_DOMAIN}/doc-sync`),
      hkdfHmacKey(material, `${PROTOCOL_DOMAIN}/rendezvous`),
      hkdfBits(material, `${PROTOCOL_DOMAIN}/identity`, 32),
      hkdfBits(material, `${PROTOCOL_DOMAIN}/box`, 32),
      hkdfHmacKey(material, `${PROTOCOL_DOMAIN}/mesh`),
      hkdfBits(material, `${PROTOCOL_DOMAIN}/pulse`, 32),
    ]);
    return new KeyRing(toHex(idBytes), wrapKey, indexKey, convKey, docRoot, syncKey, rendezvousKey, identitySeed, boxSeed, meshRoot, pulseBytes);
  }

  /**
   * The private-network key of this vault's devices for `epoch` (mesh.ts): HMAC(meshRoot, "epoch:" ‖ n), as an
   * HMAC-SHA-256 key that can only sign. Revoking a device moves the vault to the next epoch.
   */
  async meshKey(epoch: number): Promise<CryptoKey> {
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new CryptoError('mesh epoch must be a non-negative integer');
    const raw = await hmac(this.meshRoot, te.encode(`epoch:${epoch}`));
    return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }

  /** Per-file content key. Convergent: deterministic in (user, plaintext). Random: fresh 32 bytes. */
  async fileKey(plaintextHash: Uint8Array, policy: KeyPolicy): Promise<Uint8Array> {
    if (policy === 'random') return randomBytes(KEY_LENGTH);
    if (plaintextHash.length !== 32) throw new CryptoError('plaintextHash must be sha-256');
    return hmac(this.convKey, plaintextHash);
  }

  /**
   * Per-chunk convergent key: HMAC(convKey, "chunk:" ‖ SHA-256(chunk)). The same chunk gets the same key — and so
   * the same ciphertext block — in every file and version of THIS user, which is what makes versions deduplicate.
   * Other users have other convKeys, so nothing is shared across users. Domain-separated from fileKey.
   */
  async chunkKey(chunkHash: Uint8Array): Promise<Uint8Array> {
    if (chunkHash.length !== 32) throw new CryptoError('chunkHash must be sha-256');
    return hmac(this.convKey, concat(te.encode('chunk:'), chunkHash));
  }

  /** Wrap a content key (not called in this repository). Output: iv ‖ ct (random iv). */
  async wrap(contentKey: Uint8Array): Promise<Uint8Array> {
    if (contentKey.length !== KEY_LENGTH) throw new CryptoError('content key must be 32 bytes');
    return aesGcmEncrypt(this.wrapKey, randomBytes(IV_LENGTH), contentKey, AAD_WRAP);
  }

  async unwrap(wrapped: Uint8Array): Promise<Uint8Array> {
    const key = await aesGcmDecrypt(this.wrapKey, wrapped, AAD_WRAP);
    if (key.length !== KEY_LENGTH) throw new CryptoError('unwrapped key has wrong length');
    return key;
  }

  /** Seal a JSON-serialisable object for the local index (names, sizes, caps stay private at rest). */
  async sealJSON(value: unknown): Promise<Uint8Array> {
    return aesGcmEncrypt(this.indexKey, randomBytes(IV_LENGTH), te.encode(JSON.stringify(value)), AAD_INDEX);
  }

  async openJSON<T = unknown>(sealed: Uint8Array): Promise<T> {
    return JSON.parse(td.decode(await aesGcmDecrypt(this.indexKey, sealed, AAD_INDEX))) as T;
  }

  /**
   * Seal raw bytes for local storage (e.g. the SQLite index snapshot). `purpose` is bound as AAD, so a sealed
   * blob made for one purpose cannot be swapped in for another. Output: iv ‖ ct (random iv).
   */
  async sealBytes(plaintext: Uint8Array, purpose: string): Promise<Uint8Array> {
    return aesGcmEncrypt(this.indexKey, randomBytes(IV_LENGTH), plaintext, te.encode(AAD_SEALED_BYTES + purpose));
  }

  async openBytes(sealed: Uint8Array, purpose: string): Promise<Uint8Array> {
    return aesGcmDecrypt(this.indexKey, sealed, te.encode(AAD_SEALED_BYTES + purpose));
  }

  /** Per-document AES-GCM key: HMAC(docRoot, "doc:" ‖ docId). Each document's blocks have their own key. */
  private docKey(docId: string): Promise<CryptoKey> {
    let key = this.docKeys.get(docId);
    if (!key) {
      key = hmac(this.docRoot, te.encode(`doc:${docId}`)).then((raw) =>
        crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt']));
      this.docKeys.set(docId, key);
    }
    return key;
  }

  /**
   * Seal one block of a document (snapshot or change). The document id is bound as AAD. Output: iv ‖ ct. Padded to a
   * size bucket (padding.ts) when `pad` is set, by default when padded doc writes are switched on.
   */
  async sealDoc(docId: string, plaintext: Uint8Array, opts: { pad?: boolean } = {}): Promise<Uint8Array> {
    const body = (opts.pad ?? paddedWrites.doc) ? padPayload(plaintext, SEAL_OVERHEAD, undefined, MIN_DOC_BUCKET) : plaintext;
    return aesGcmEncrypt(await this.docKey(docId), randomBytes(IV_LENGTH), body, te.encode(AAD_DOC + docId));
  }

  /** Opens a document block, padded or not. */
  async openDoc(docId: string, sealed: Uint8Array): Promise<Uint8Array> {
    return unpadSealed(await aesGcmDecrypt(await this.docKey(docId), sealed, te.encode(AAD_DOC + docId)));
  }

  /**
   * Seal a message for this user's other devices. Anyone else sees random bytes. With `pad`, the sealed output is
   * one size bucket long (padding.ts), never over `max` bytes.
   */
  async sealSync(value: unknown, opts: { pad?: boolean; max?: number } = {}): Promise<Uint8Array> {
    const json = te.encode(JSON.stringify(value));
    return aesGcmEncrypt(this.syncKey, randomBytes(IV_LENGTH), opts.pad ? padPayload(json, SEAL_OVERHEAD, opts.max) : json, AAD_SYNC);
  }

  /** Opens a sync message, padded or not. */
  async openSync<T = unknown>(sealed: Uint8Array): Promise<T> {
    return JSON.parse(td.decode(unpadSealed(await aesGcmDecrypt(this.syncKey, sealed, AAD_SYNC)))) as T;
  }

  /**
   * 32-byte secret meeting point for this user's devices in `epoch` (e.g. the UTC day). Devices announce and look
   * up a DHT key made from it; it changes every epoch, so the DHT cannot link one user's sessions over time.
   */
  async rendezvous(epoch: number): Promise<Uint8Array> {
    return hmac(this.rendezvousKey, te.encode(`rendezvous:${epoch}`));
  }
}

// ───────────────────────────── Chunk padding (size classes) ─────────────────────────────

export class PaddingError extends CryptoError {}

/**
 * Padmé size class (Nikitin et al., PETS 2019): rounds a length up so that at most O(log log L) bits of it remain,
 * with at most ~11% overhead (≈3% for the 128 KiB chunks Ghostdrive makes).
 */
export function padmeLength(length: number): number {
  if (length < 2) return length;
  const e = Math.floor(Math.log2(length));
  const s = Math.floor(Math.log2(e)) + 1;
  const lastBits = e - s;
  const mask = 2 ** lastBits - 1;
  return Math.floor((length + mask) / (mask + 1)) * (mask + 1);
}

/** ISO/IEC 7816-4 padding to the size class of `length + 1`, capped at `max`: data ‖ 0x80 ‖ 0x00…. */
export function padChunk(data: Uint8Array, max: number): Uint8Array {
  const target = Math.min(Math.max(padmeLength(data.length + 1), data.length + 1), max);
  if (target < data.length + 1) throw new PaddingError('chunk too large to pad');
  const out = new Uint8Array(target);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

export function unpadChunk(padded: Uint8Array): Uint8Array {
  let i = padded.length - 1;
  while (i >= 0 && padded[i] === 0) i--;
  if (i < 0 || padded[i] !== 0x80) throw new PaddingError('bad chunk padding');
  return padded.subarray(0, i);
}

// ───────────────────────────── ContentCipher (per file) ─────────────────────────────

export class ContentCipher {
  private constructor(private readonly encKey: CryptoKey, private readonly ivKey: CryptoKey) {}

  static async fromKey(contentKey: Uint8Array): Promise<ContentCipher> {
    if (contentKey.length !== KEY_LENGTH) throw new CryptoError('content key must be 32 bytes');
    const material = await hkdfMaterial(contentKey);
    const salt = te.encode(`${PROTOCOL_DOMAIN}/file`);
    const [encKey, ivKey] = await Promise.all([
      hkdfAesKey(material, 'enc', salt),
      hkdfHmacKey(material, 'iv', salt),
    ]);
    return new ContentCipher(encKey, ivKey);
  }

  private async ivFor(plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    const digest = await sha256(plaintext);
    return (await hmac(this.ivKey, concat(aad, digest))).subarray(0, IV_LENGTH);
  }

  /** Encrypt one plaintext chunk into a block: IV ‖ AES-GCM ciphertext (deterministic for this key). Unpadded (v1). */
  async encryptChunk(plaintext: Uint8Array): Promise<Uint8Array> {
    return aesGcmEncrypt(this.encKey, await this.ivFor(plaintext, AAD_CHUNK), plaintext, AAD_CHUNK);
  }

  /**
   * Encrypt one chunk padded to its size class: a block holder no longer learns the exact chunk length,
   * which with content-defined chunking can identify a known public file. Falls back to the unpadded form only for a
   * chunk already at the maximum size (one size class of its own), so every block stays one IPFS leaf.
   */
  async encryptChunkPadded(plaintext: Uint8Array, maxPadded: number): Promise<Uint8Array> {
    if (plaintext.length + 1 > maxPadded) return this.encryptChunk(plaintext);
    const padded = padChunk(plaintext, maxPadded);
    return aesGcmEncrypt(this.encKey, await this.ivFor(padded, AAD_CHUNK_PADDED), padded, AAD_CHUNK_PADDED);
  }

  /** Reads a padded block (v2) or an unpadded one (v1); the AAD tells them apart, so neither is ever misread. */
  async decryptChunk(block: Uint8Array): Promise<Uint8Array> {
    try {
      return unpadChunk(await aesGcmDecrypt(this.encKey, block, AAD_CHUNK_PADDED));
    } catch (err) {
      if (err instanceof PaddingError) throw err;
      return aesGcmDecrypt(this.encKey, block, AAD_CHUNK);
    }
  }

  async encryptManifest(bytes: Uint8Array): Promise<Uint8Array> {
    return aesGcmEncrypt(this.encKey, await this.ivFor(bytes, AAD_MANIFEST), bytes, AAD_MANIFEST);
  }

  async decryptManifest(block: Uint8Array): Promise<Uint8Array> {
    return aesGcmDecrypt(this.encKey, block, AAD_MANIFEST);
  }

  /** Chunk-list blocks hold part of a large file's chunk list (see manifest `lists`). */
  async encryptList(bytes: Uint8Array): Promise<Uint8Array> {
    return aesGcmEncrypt(this.encKey, await this.ivFor(bytes, AAD_LIST), bytes, AAD_LIST);
  }

  async decryptList(block: Uint8Array): Promise<Uint8Array> {
    return aesGcmDecrypt(this.encKey, block, AAD_LIST);
  }
}

// ───────────────────────────── Sharing (ECDH P-256) ─────────────────────────────

export interface IdentityKeyPair {
  readonly publicKeyJwk: JsonWebKey;
  readonly privateKey: CryptoKey;
}

export interface SealedKey {
  readonly ephemeralPublicKeyJwk: JsonWebKey;
  /** base64url(iv ‖ ct) */
  readonly sealed: string;
}

export async function generateIdentityKeyPair(): Promise<IdentityKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey', 'deriveBits']);
  return { publicKeyJwk: await crypto.subtle.exportKey('jwk', pair.publicKey), privateKey: pair.privateKey };
}

async function ecdhShared(privateKey: CryptoKey, publicKeyJwk: JsonWebKey): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey('jwk', publicKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, privateKey, 256);
  const material = await hkdfMaterial(new Uint8Array(bits));
  return hkdfAesKey(material, `${PROTOCOL_DOMAIN}/share`, te.encode(`${PROTOCOL_DOMAIN}/share-salt`));
}

/** Seal a content key to a recipient's P-256 public key (ephemeral ECDH + HKDF + AES-GCM). */
export async function sealForRecipient(contentKey: Uint8Array, recipientPublicKeyJwk: JsonWebKey): Promise<SealedKey> {
  // openFromSender only accepts a 32-byte key: refuse here instead of sealing a key nobody can open
  if (contentKey.length !== KEY_LENGTH) throw new CryptoError('content key must be 32 bytes');
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const key = await ecdhShared(eph.privateKey, recipientPublicKeyJwk);
  const sealed = await aesGcmEncrypt(key, randomBytes(IV_LENGTH), contentKey, AAD_SHARE);
  return { ephemeralPublicKeyJwk: await crypto.subtle.exportKey('jwk', eph.publicKey), sealed: base64urlEncode(sealed) };
}

export async function openFromSender(sealedKey: SealedKey, recipient: IdentityKeyPair): Promise<Uint8Array> {
  const key = await ecdhShared(recipient.privateKey, sealedKey.ephemeralPublicKeyJwk);
  const out = await aesGcmDecrypt(key, base64urlDecode(sealedKey.sealed), AAD_SHARE);
  if (out.length !== KEY_LENGTH) throw new CryptoError('opened key has wrong length');
  return out;
}

export { bytesEqual };
