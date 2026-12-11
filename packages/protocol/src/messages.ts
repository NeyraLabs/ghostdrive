/**
 * Messages between Ghost IDs. A person's mailbox is derived from the vault root (so every device can open what the
 * person receives); the sender seals a message to it and signs the envelope with their Ghost ID key. Relays and nodes
 * carry ciphertext only.
 *
 * v2, post-quantum hybrid (the default): the mailbox key (`boxKey`) is an X-Wing public key, X25519 + ML-KEM-768
 * (draft-connolly-cfrg-xwing-kem, @noble/post-quantum `ml_kem768_x25519`). A message stays private unless BOTH X25519
 * and ML-KEM-768 are broken, so ciphertext recorded today is not opened by a quantum computer later; file
 * capabilities shared in messages are covered too.
 *
 *   (kem, shared) = X-Wing.Encapsulate(recipient boxKey)
 *   key     = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg-pq")   → AES-256-GCM
 *   ct      = AES-GCM(key, iv, body JSON, aad = "v2" ‖ to ‖ from ‖ kem ‖ id)
 *   sig     = Ed25519(sender, aad ‖ iv ‖ ct)
 *
 * v1, X25519 only: still opened, and still sent to a 32-byte boxKey (contacts saved before v2).
 *
 *   shared  = X25519(ephemeral, recipient mailbox)
 *   key     = HKDF-SHA256(shared, salt "drive369/v3/msg-salt", info "drive369/v3/msg")   → AES-256-GCM
 *   ct      = AES-GCM(key, iv, body JSON, aad = to ‖ from ‖ eph ‖ id)
 *   sig     = Ed25519(sender, to ‖ from ‖ eph ‖ id ‖ iv ‖ ct)
 *
 * An identity record is what a peer answers when asked who a Ghost ID is: the mailbox key, the alias claim and
 * a timestamp, signed by the Ghost ID key. It is self-authenticating because the Ghost ID is the public key.
 */
import { ml_kem768_x25519 as XWing } from '@noble/post-quantum/hybrid.js';
import { base32Decode, base32Encode, cidFromDigest, sha256 } from './cid.js';
import type { Identity} from './identity.js';
import { IdentityError, publicKeyOf, verifySignature } from './identity.js';
import { PaddedFormatError, padPayload, paddedWrites, unpadPayload } from './padding.js';

const te = new TextEncoder();
const td = new TextDecoder();
/** Same string as crypto.ts PROTOCOL_DOMAIN; not imported, because crypto.ts imports this module (KeyRing.mailbox). */
const PROTOCOL_DOMAIN = 'drive369/v3';
const X = { name: 'X25519' } as const;
const PKCS8_X25519 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const MSG_SALT = te.encode(`${PROTOCOL_DOMAIN}/msg-salt`);
const MSG_INFO = te.encode(`${PROTOCOL_DOMAIN}/msg`);
const MSG_INFO_PQ = te.encode(`${PROTOCOL_DOMAIN}/msg-pq`);
const XWING_SEED_DOMAIN = te.encode(`${PROTOCOL_DOMAIN}/mailbox-xwing`);
/** Bytes of an X-Wing public key (boxKey v2) and ciphertext. */
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
const X25519_KEY_BYTES = 32;
export const MAX_MESSAGE_BYTES = 64 * 1024;
const MSG_TAG_BYTES = 16;
/** A padded message never grows past this (the 64 KiB bucket plus room for the padding marker). */
const MAX_SEALED_MESSAGE = MAX_MESSAGE_BYTES + 64;

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function importX25519Private(seed: Uint8Array): Promise<{ priv: CryptoKey; pub: Uint8Array }> {
  const pkcs8 = concat(PKCS8_X25519, seed);
  try {
    const priv = await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, X, true, ['deriveBits']);
    const jwk = await crypto.subtle.exportKey('jwk', priv);
    if (!jwk.x) throw new Error('no public key');
    const sealed = await crypto.subtle.importKey('pkcs8', await crypto.subtle.exportKey('pkcs8', priv), X, false, ['deriveBits']);
    return { priv: sealed, pub: b64urlToBytes(jwk.x) };
  } catch (err) {
    throw new IdentityError(`X25519 is not available here: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    pkcs8.fill(0);
  }
}

async function messageKey(priv: CryptoKey, peerPublic: Uint8Array): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey('raw', peerPublic as BufferSource, X, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: MSG_SALT as BufferSource, info: MSG_INFO as BufferSource }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function aesFromShared(shared: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', shared as BufferSource, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: MSG_SALT as BufferSource, info: info as BufferSource }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * The mailbox of a vault: derived from the root, so every device of the person can open their mail. It holds an
 * X-Wing key pair (v2, what `boxKey` advertises) and the X25519 key pair of v1 (to open older messages).
 */
export class Mailbox {
  private constructor(
    /** X25519 public key (v1). */
    readonly publicKey: Uint8Array,
    private readonly priv: CryptoKey,
    /** X-Wing public key (v2). */
    readonly pqPublicKey: Uint8Array,
    private readonly pqSecret: Uint8Array,
  ) {}

  static async fromSeed(seed: Uint8Array): Promise<Mailbox> {
    if (seed.length !== 32) throw new IdentityError('seed must be 32 bytes');
    const { priv, pub } = await importX25519Private(seed);
    const pqSeed = await sha256(concat(XWING_SEED_DOMAIN, seed));
    const { publicKey, secretKey } = XWing.keygen(pqSeed);
    pqSeed.fill(0);
    return new Mailbox(pub, priv, publicKey, secretKey);
  }

  /** base32 of the X-Wing public key, as carried in identity records, message bodies and contact cards. */
  get boxKey(): string { return base32Encode(this.pqPublicKey); }

  /** base32 of the v1 X25519 key: for peers that cannot read v2 yet. */
  get legacyBoxKey(): string { return base32Encode(this.publicKey); }

  /** @internal */
  key(ephemeralPublic: Uint8Array): Promise<CryptoKey> { return messageKey(this.priv, ephemeralPublic); }

  /** @internal */
  pqKey(kemCiphertext: Uint8Array): Promise<CryptoKey> {
    return aesFromShared(XWing.decapsulate(kemCiphertext, this.pqSecret), MSG_INFO_PQ);
  }
}

/** Which envelope version a boxKey takes: 2 for an X-Wing key, 1 for an X25519 key; throws otherwise. */
export function boxKeyVersion(boxKey: string): 1 | 2 {
  const n = base32Decode(boxKey).length;
  if (n === XWING_PUBLIC_KEY_BYTES) return 2;
  if (n === X25519_KEY_BYTES) return 1;
  throw new IdentityError(`a mailbox key is ${XWING_PUBLIC_KEY_BYTES} (X-Wing) or ${X25519_KEY_BYTES} (X25519) bytes, not ${n}`);
}

// ── identity records ───────────────────────────────────────────────────────

export interface IdentityRecord {
  readonly v: 1;
  readonly ghostId: string;
  /** base32 X25519 public key of the mailbox. */
  readonly boxKey: string;
  readonly alias?: string;
  /** Multiaddrs or peer ids where this person's node or devices can be reached (hints, not proof). */
  readonly reach?: readonly string[];
  readonly at: number;
  readonly sig: string;
}

function recordBytes(r: Omit<IdentityRecord, 'sig'>): Uint8Array {
  return te.encode(JSON.stringify({ v: 1, ghostId: r.ghostId, boxKey: r.boxKey, alias: r.alias ?? null, reach: [...(r.reach ?? [])], at: r.at }));
}

export async function signIdentityRecord(id: Identity, mailbox: Mailbox, extra: { alias?: string; reach?: readonly string[]; at?: number } = {}): Promise<IdentityRecord> {
  const body: Omit<IdentityRecord, 'sig'> = {
    v: 1, ghostId: id.ghostId, boxKey: mailbox.boxKey, at: extra.at ?? Date.now(),
    ...(extra.alias ? { alias: extra.alias } : {}), ...(extra.reach && extra.reach.length > 0 ? { reach: [...extra.reach] } : {}),
  };
  return { ...body, sig: base32Encode(await id.sign(recordBytes(body))) };
}

/** True when the record is signed by the key the Ghost ID names, in the one shape signIdentityRecord writes. */
export async function verifyIdentityRecord(r: IdentityRecord): Promise<boolean> {
  try {
    if (r.v !== 1 || typeof r.ghostId !== 'string' || typeof r.boxKey !== 'string' || typeof r.sig !== 'string') return false;
    // recordBytes spells an absent alias and a null one the same, an absent reach and an empty one the same,
    // and a reach string as its characters: a carrier could re-spell a signed record into variants that
    // still verify. Only the shape the signer writes counts (alias/reach present only when non-empty).
    if (!/^[a-z2-7]{52}$/.test(r.ghostId)) return false;
    if (r.alias !== undefined && (typeof r.alias !== 'string' || !r.alias)) return false;
    if (r.reach !== undefined && (!Array.isArray(r.reach) || r.reach.length === 0 || !r.reach.every((x) => typeof x === 'string'))) return false;
    if (!/^[a-z2-7]+$/.test(r.boxKey) || !/^[a-z2-7]+$/.test(r.sig) || base32Decode(r.sig).length !== 64) return false;
    boxKeyVersion(r.boxKey);
    return await verifySignature(publicKeyOf(r.ghostId), recordBytes(r), base32Decode(r.sig));
  } catch { return false; }
}

/** The DHT rendezvous for a Ghost ID: whoever can receive for it provides this CID. Public, deterministic. */
export async function identityCid(ghostId: string): Promise<string> {
  return cidFromDigest(await sha256(te.encode(`${PROTOCOL_DOMAIN}/identity-rendezvous/${ghostId.toLowerCase()}`)));
}

// ── envelopes ──────────────────────────────────────────────────────────────

export interface MessageBody {
  readonly text: string;
  readonly at: number;
  /** The sender's mailbox key and alias claim, so the recipient can reply without a lookup. */
  readonly boxKey: string;
  readonly alias?: string;
  /** Read capability of a file in the sender's vault shared with this message. */
  readonly cap?: string;
  /** An invite to a group: its id, name and root. Only the addressee's mailbox can open it. */
  readonly group?: { readonly id: string; readonly name: string; readonly root: string };
  // ── identifiers reserved for products built on the protocol ──────────────────────────────────────────────────
  /**
   * A product's exchange between two agents (a request to countersign, the countersigned reply). Opaque here: the product
   * checks every field and every signature in it before anything counts. The field name is a wire constant.
   */
  readonly city?: { readonly kind: string; readonly [k: string]: unknown };
  /**
   * A product's item share with this Ghost ID, or taking a share back. Typed here, but a stranger's
   * input all the same: the product reads it only through its own parser, and saves nothing without the person's yes.
   * The field name is a wire constant.
   */
  readonly pass?:
    | { readonly v: 1; readonly kind: 'share'; readonly shareId: string; readonly item: unknown; readonly expires?: number }
    | { readonly v: 1; readonly kind: 'revoke'; readonly shareId: string };
  // ── end of the identifiers reserved for products built on the protocol ─────────────────────────────────────────
}

interface EnvelopeBase {
  /** Random id (base32, 16 bytes), also the AAD binding. */
  readonly id: string;
  readonly to: string;
  readonly from: string;
  readonly iv: string;
  readonly ct: string;
  readonly sig: string;
}
export interface EnvelopeV1 extends EnvelopeBase {
  readonly v: 1;
  /** base32 ephemeral X25519 public key. */
  readonly eph: string;
}
export interface EnvelopeV2 extends EnvelopeBase {
  readonly v: 2;
  /** base32 X-Wing ciphertext. */
  readonly kem: string;
}
export type Envelope = EnvelopeV1 | EnvelopeV2;

const GHOST_ID_FORMAT = /^[a-z2-7]{52}$/;
const BASE32 = /^[a-z2-7]+$/;

type Head = { v: 1; to: string; from: string; eph: string; id: string } | { v: 2; to: string; from: string; kem: string; id: string };
const aad = (e: Head): Uint8Array => te.encode(e.v === 2 ? `v2|${e.to}|${e.from}|${e.kem}|${e.id}` : `${e.to}|${e.from}|${e.eph}|${e.id}`);
const signed = (e: Head & { iv: string; ct: string }): Uint8Array => concat(aad(e), base32Decode(e.iv), base32Decode(e.ct));

export interface Recipient { readonly ghostId: string; readonly boxKey: string }

/** Seals to `to.boxKey`: hybrid post-quantum (v2) for an X-Wing key, X25519 (v1) for an older 32-byte key. */
export async function sealMessage(sender: Identity, senderMailbox: Mailbox, to: Recipient, body: Omit<MessageBody, 'boxKey'> & { boxKey?: string }, opts: { pad?: boolean } = {}): Promise<Envelope> {
  const json = te.encode(JSON.stringify({ ...body, boxKey: body.boxKey ?? senderMailbox.boxKey }));
  if (json.length > MAX_MESSAGE_BYTES) throw new IdentityError(`message over ${MAX_MESSAGE_BYTES} bytes`);
  // the length a relay sees is one size bucket (padding.ts); the 16-byte tag is the only overhead in `ct`
  const plain = (opts.pad ?? paddedWrites.mail) ? padPayload(json, MSG_TAG_BYTES, MAX_SEALED_MESSAGE) : json;
  const id = base32Encode(crypto.getRandomValues(new Uint8Array(16)));
  if (boxKeyVersion(to.boxKey) === 2) {
    const { cipherText, sharedSecret } = XWing.encapsulate(base32Decode(to.boxKey));
    const key = await aesFromShared(sharedSecret, MSG_INFO_PQ);
    sharedSecret.fill(0);
    const head = { v: 2 as const, id, to: to.ghostId.toLowerCase(), from: sender.ghostId, kem: base32Encode(cipherText) };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) as BufferSource }, key, plain as BufferSource));
    const partial = { ...head, iv: base32Encode(iv), ct: base32Encode(ct) };
    return { ...partial, sig: base32Encode(await sender.sign(signed(partial))) };
  }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  let eph: { priv: CryptoKey; pub: Uint8Array };
  try { eph = await importX25519Private(seed); } finally { seed.fill(0); }
  const key = await messageKey(eph.priv, base32Decode(to.boxKey));
  const head = { v: 1 as const, id, to: to.ghostId.toLowerCase(), from: sender.ghostId, eph: base32Encode(eph.pub) };
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(head) as BufferSource }, key, plain as BufferSource));
  const partial = { ...head, iv: base32Encode(iv), ct: base32Encode(ct) };
  return { ...partial, sig: base32Encode(await sender.sign(signed(partial))) };
}

/** Checks the sender's signature; says nothing about whether we can open it. */
export async function verifyEnvelope(e: Envelope): Promise<boolean> {
  try {
    if (e.v !== 1 && e.v !== 2) return false;
    for (const k of ['id', 'to', 'from', 'iv', 'ct', 'sig'] as const) if (typeof e[k] !== 'string') return false;
    if (e.v === 1 ? typeof e.eph !== 'string' : typeof e.kem !== 'string' || base32Decode(e.kem).length !== XWING_CIPHERTEXT_BYTES) return false;
    // every field of the signed bytes in its one spelling and length: the `|`-joined head and the iv/ct bytes then
    // split one way only, so a carrier cannot re-cut a signed envelope into variants that verify
    if (!GHOST_ID_FORMAT.test(e.to) || !GHOST_ID_FORMAT.test(e.from) || !BASE32.test(e.id) || base32Decode(e.id).length !== 16) return false;
    if (!BASE32.test(e.iv) || base32Decode(e.iv).length !== 12) return false;
    if (e.v === 1 && (!BASE32.test(e.eph) || base32Decode(e.eph).length !== 32)) return false;
    if (e.ct.length > MAX_MESSAGE_BYTES * 2) return false;
    return await verifySignature(publicKeyOf(e.from), signed(e), base32Decode(e.sig));
  } catch { return false; }
}

export interface OpenedMessage {
  readonly from: string;
  readonly id: string;
  readonly body: MessageBody;
  /** True when the envelope was hybrid post-quantum (v2). */
  readonly pq: boolean;
}

/** Opens an envelope addressed to this mailbox. Throws when it is not for us, forged or unreadable. */
export async function openMessage(e: Envelope, me: { ghostId: string; mailbox: Mailbox }): Promise<OpenedMessage> {
  if (e.to.toLowerCase() !== me.ghostId.toLowerCase()) throw new IdentityError('not addressed to this Ghost ID');
  if (!(await verifyEnvelope(e))) throw new IdentityError('envelope signature does not verify');
  let key: CryptoKey;
  try {
    key = e.v === 2 ? await me.mailbox.pqKey(base32Decode(e.kem)) : await me.mailbox.key(base32Decode(e.eph));
  } catch { throw new IdentityError('could not open the message (wrong mailbox or damaged)'); }
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base32Decode(e.iv) as BufferSource, additionalData: aad(e) as BufferSource }, key, base32Decode(e.ct) as BufferSource);
  } catch { throw new IdentityError('could not open the message (wrong mailbox or damaged)'); }
  let payload: Uint8Array;
  try { payload = unpadPayload(new Uint8Array(plain)); } catch (err) {
    if (err instanceof PaddedFormatError) throw new IdentityError('could not open the message (bad padding)');
    throw err;
  }
  const body = JSON.parse(td.decode(payload)) as MessageBody;
  if (typeof body.text !== 'string' || typeof body.at !== 'number' || typeof body.boxKey !== 'string') throw new IdentityError('malformed message body');
  return { from: e.from, id: e.id, body, pq: e.v === 2 };
}
