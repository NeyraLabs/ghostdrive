/**
 * Size buckets for sealed updates. An observer of sync traffic (a relay, a peer, a provider holding change blocks)
 * sees how long each ciphertext is; without padding that length says how much changed. Every padded payload is
 * grown to the smallest bucket that holds it, so its ciphertext length tells only the bucket.
 *
 * The padding lives inside the AEAD: plaintext = PAD_MAGIC ‖ payload ‖ 0x80 ‖ 0x00…, so its length and content are
 * authenticated with the rest. A reader tells the two formats apart by the first byte: padded plaintext starts with
 * 0x00, while what was sealed before is JSON (starts with "{") or Automerge (starts with 0x85). Readers take both;
 * writers pad where the reader is known to understand it (docs/PADDING.md has the migration).
 *
 * Buckets are powers of two from 1 KiB (256 bytes for document blocks) to 256 KiB, then Padmé size classes
 * (crypto.ts) above that: a length says only its power of two (at most 11 choices under 256 KiB). bench/padding.ts
 * measures the cost on real edits: about +50% bytes on sync frames, snapshots and mail, +73% on tiny change blocks.
 */

import { padmeLength } from './crypto.js';

/** Marks a padded plaintext: 0x00 'G' 'P' version 1. Neither JSON nor Automerge can start with 0x00. */
export const PAD_MAGIC = Uint8Array.of(0x00, 0x47, 0x50, 0x01);

/** Smallest bucket of a sync frame or a message. */
export const MIN_BUCKET = 1024;
/** Smallest bucket of a document block: most change blocks are a few hundred bytes (bench/padding.ts). */
export const MIN_DOC_BUCKET = 256;
export const MAX_POW2_BUCKET = 256 * 1024;

export class PaddedFormatError extends Error {}

/**
 * The bucket a sealed message of `sealedLength` bytes goes to: the smallest power of two from 1 KiB that holds it,
 * a Padmé class above 256 KiB, never more than `max` (a channel's frame limit; a payload that only fits at `max`
 * is grown to exactly `max`). `min` is the smallest bucket (1 KiB, or 256 bytes for document blocks). A payload
 * longer than `max` fits no bucket under the limit and throws, as does a `min` above `max`: silently returning a
 * length over the limit would only get the frame dropped by the relay or peer that enforces it.
 */
export function bucketFor(sealedLength: number, max = Number.POSITIVE_INFINITY, min = MIN_BUCKET): number {
  if (!Number.isSafeInteger(sealedLength) || sealedLength < 0) throw new RangeError(`sealed length ${sealedLength} is not a byte length`);
  if (!(max > 0) || !Number.isSafeInteger(min) || min <= 0) throw new RangeError(`bucket bounds min ${min}, max ${max} are not byte lengths`);
  if (min > max) throw new RangeError(`smallest bucket ${min} exceeds frame limit ${max}`);
  if (sealedLength > max) throw new RangeError(`sealed length ${sealedLength} exceeds frame limit ${max}`);
  let b: number;
  if (sealedLength <= min) b = min;
  else if (sealedLength <= MAX_POW2_BUCKET) b = 2 ** Math.ceil(Math.log2(sealedLength));
  else b = padmeLength(sealedLength);
  return Math.max(sealedLength, Math.min(b, max));
}

/**
 * The plaintext to seal for `payload` so that the sealed output (plaintext + `overhead`: the IV and tag the cipher
 * adds) is exactly one bucket long.
 */
export function padPayload(payload: Uint8Array, overhead: number, max?: number, min?: number): Uint8Array {
  const least = PAD_MAGIC.length + payload.length + 1 + overhead;
  const total = bucketFor(least, max, min);
  const out = new Uint8Array(total - overhead);
  out.set(PAD_MAGIC, 0);
  out.set(payload, PAD_MAGIC.length);
  out[PAD_MAGIC.length + payload.length] = 0x80;
  return out;
}

/** Whether an opened plaintext is in the padded format. */
export function isPadded(plain: Uint8Array): boolean {
  return plain.length > PAD_MAGIC.length && PAD_MAGIC.every((b, i) => plain[i] === b);
}

/** The payload of an opened plaintext: unpadded when padded, as it is when it was sealed before padding existed. */
export function unpadPayload(plain: Uint8Array): Uint8Array {
  if (!isPadded(plain)) return plain;
  let i = plain.length - 1;
  while (i >= PAD_MAGIC.length && plain[i] === 0) i--;
  if (i < PAD_MAGIC.length || plain[i] !== 0x80) throw new PaddedFormatError('bad padding');
  return plain.subarray(PAD_MAGIC.length, i);
}

/**
 * Which sealed updates are written padded. Readers accept both formats on every channel from this release on.
 * - `sync`: device-to-device frames, padded per link once the other device's announcement says it reads padding.
 * - `doc`, `mail`, `presence`: read by devices and mailboxes this one cannot ask first, so they are written padded
 *   only when switched on (the release after readers ship, docs/PADDING.md), or now by GHOSTDRIVE_PAD_WRITES=1.
 */
export const paddedWrites = {
  doc: readEnvFlag(),
  mail: readEnvFlag(),
  presence: readEnvFlag(),
};

function readEnvFlag(): boolean {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    return env?.GHOSTDRIVE_PAD_WRITES === '1';
  } catch { return false; }
}
