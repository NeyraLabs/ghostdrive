/**
 * Unlinkable reward notes for MiningVault.sol (the open question of "a practical strong-anonymity
 * protocol for rewards").
 *
 * The cumulative claims tree says `address → total` in public: whoever reads it knows who earned what, and every
 * claim links the same address across epochs. A note pays a one-time address instead, derived as in EIP-5564 stealth
 * addresses. The contributor gives the operator one claim key P = p·G (secp256k1), off-chain, once. Each epoch the
 * operator draws an ephemeral secret r and computes
 *
 *   s = keccak("drive369/v3/note-share" ‖ compress(r·P)) mod n
 *   A = address(P + s·G)
 *
 * and publishes (A, R = r·G, epoch, amount) beside the root. The contributor scans with p: s = keccak(… ‖ compress(p·R)),
 * and if address((p + s)·G) = A the note is theirs; they spend it by signing `NoteClaim(epoch, amount, recipient)` with
 * p + s for any recipient they name. On chain a note is an address that appears once and a recipient of their choosing;
 * nothing ties two epochs together and nothing names the contributor's wallet.
 *
 * What this does not hide: the operator that built the tree knows r and P, so it can link its own notes, exactly as it
 * can today from the receipts it settled. Hiding the note from the operator too needs a membership proof the EVM can
 * verify; that is the next step, not this one.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import type { Address, Hex32 } from './miningClaims.js';

type Hex = Hex32;

/** Group order of secp256k1. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SHARE_DOMAIN = new TextEncoder().encode('drive369/v3/note-share');
/** A payout string that asks for notes instead of a plain address: `stealth:0x` + 33-byte compressed claim key. */
export const STEALTH_PREFIX = 'stealth:';

const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const hexBytes = (h: string): Uint8Array => Uint8Array.from((h.replace(/^0x/, '').match(/../g) ?? []).map((x) => parseInt(x, 16)));
const bytesOf = (v: Uint8Array | string): Uint8Array => (typeof v === 'string' ? hexBytes(v) : v);
const bigintOf = (b: Uint8Array): bigint => BigInt(toHex(b));
const scalarBytes = (v: bigint): Uint8Array => hexBytes(v.toString(16).padStart(64, '0'));
const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

const checkScalar = (v: bigint, what: string): bigint => {
  if (v <= 0n || v >= N) throw new RangeError(`${what} is not a valid secp256k1 scalar`);
  return v;
};

/** The EVM address of a secp256k1 public key (compressed or not). */
export function addressOf(pub: Uint8Array | Hex): Address {
  const uncompressed = secp256k1.Point.fromBytes(bytesOf(pub)).toBytes(false);
  return `0x${toHex(keccak_256(uncompressed.subarray(1))).slice(-40)}`;
}

/** A fresh 32-byte secret (claim key or ephemeral key). */
export const randomSecret = (): Uint8Array => secp256k1.utils.randomSecretKey();

/** The claim key a contributor hands the operator: compressed, 33 bytes. */
export const claimPublicKey = (claimSecret: Uint8Array): Uint8Array => secp256k1.getPublicKey(claimSecret, true);

/** `stealth:0x…` for a claim key, the form `payoutOf` returns when the contributor wants notes. */
export function stealthPayout(claimPub: Uint8Array | Hex): string {
  // Only the form parseStealthPayout reads back: a 33-byte compressed point, spelled canonically. Anything else
  // (a short key, an uncompressed key, hex with a trailing nibble or non-hex pairs bytesOf would silently drop
  // or zero) would be stored as a payout string the epoch then refuses, stranding the contributor's rewards.
  if (typeof claimPub === 'string' && !/^0x[0-9a-fA-F]{66}$/.test(claimPub)) {
    throw new Error('a stealth payout is stealth:0x + a 33-byte compressed claim key');
  }
  const bytes = bytesOf(claimPub);
  if (bytes.length !== 33) throw new Error('a stealth payout is stealth:0x + a 33-byte compressed claim key');
  secp256k1.Point.fromBytes(bytes).assertValidity();
  return `${STEALTH_PREFIX}${toHex(bytes)}`;
}

/** The compressed claim key inside a `stealth:` payout string, or null when the string is not one. Throws when malformed. */
export function parseStealthPayout(payout: string): Uint8Array | null {
  if (!payout.startsWith(STEALTH_PREFIX)) return null;
  const hex = payout.slice(STEALTH_PREFIX.length);
  if (!/^0x[0-9a-fA-F]{66}$/.test(hex)) throw new Error('a stealth payout is stealth:0x + a 33-byte compressed claim key');
  secp256k1.Point.fromBytes(hexBytes(hex)).assertValidity();
  return hexBytes(hex);
}

const sharedScalar = (sharedPoint: Uint8Array): bigint => {
  const s = bigintOf(keccak_256(concat(SHARE_DOMAIN, sharedPoint))) % N;
  if (s === 0n) throw new Error('degenerate shared secret');
  return s;
};

export interface Note {
  readonly noteAddress: Address;
  readonly epoch: number;
  readonly amount: bigint;
}

/** What the operator publishes beside the root so contributors can scan for their notes. */
export interface PublishedNote extends Note {
  /** R = r·G, compressed. */
  readonly ephemeralPub: Hex;
}

/** Operator side: the one-time address for a claim key under a fresh ephemeral secret. */
export function deriveNote(claimPub: Uint8Array | Hex, ephemeralSecret: Uint8Array): { noteAddress: Address; ephemeralPub: Hex } {
  const P = secp256k1.Point.fromBytes(bytesOf(claimPub));
  const r = checkScalar(bigintOf(ephemeralSecret), 'ephemeral secret');
  const s = sharedScalar(P.multiply(r).toBytes(true));
  const A = P.add(secp256k1.Point.BASE.multiply(s));
  return { noteAddress: addressOf(A.toBytes(true)), ephemeralPub: toHex(secp256k1.getPublicKey(ephemeralSecret, true)) };
}

/** Contributor side: the secret that spends the note published under `ephemeralPub`, whether or not it is ours. */
export function recoverNoteSecret(claimSecret: Uint8Array, ephemeralPub: Hex | Uint8Array): Uint8Array {
  const R = secp256k1.Point.fromBytes(bytesOf(ephemeralPub));
  const p = checkScalar(bigintOf(claimSecret), 'claim secret');
  const s = sharedScalar(R.multiply(p).toBytes(true));
  return scalarBytes((p + s) % N);
}

/** The notes in a published list that `claimSecret` can spend, each with its spending secret. */
export function scanNotes(claimSecret: Uint8Array, notes: readonly PublishedNote[]): (PublishedNote & { noteSecret: Uint8Array })[] {
  const out: (PublishedNote & { noteSecret: Uint8Array })[] = [];
  for (const n of notes) {
    const noteSecret = recoverNoteSecret(claimSecret, n.ephemeralPub);
    if (addressOf(secp256k1.getPublicKey(noteSecret, true)) === n.noteAddress.toLowerCase()) out.push({ ...n, noteSecret });
  }
  return out;
}

/**
 * Signs a MiningVault `NoteClaim` digest with a note's secret: 65 bytes r ‖ s ‖ v (v = 27 or 28, low s), the form
 * OpenZeppelin's ECDSA.recover expects.
 */
export function signNoteClaim(noteSecret: Uint8Array, digest: Hex): Hex {
  const sig = secp256k1.Signature.fromBytes(secp256k1.sign(hexBytes(digest), noteSecret, { prehash: false, lowS: true, format: 'recovered' }), 'recovered');
  const out = new Uint8Array(65);
  out.set(scalarBytes(sig.r), 0);
  out.set(scalarBytes(sig.s), 32);
  out[64] = 27 + (sig.recovery ?? 0);
  return toHex(out);
}
