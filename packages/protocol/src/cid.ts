/**
 * CIDv1 encoding without dependencies.
 *
 * Every v3 block is identified exactly the way IPFS identifies a raw leaf:
 *   CIDv1 = <version 1> <codec raw 0x55> <multihash sha2-256 0x12 0x20 digest[32]>
 *   string = multibase base32 lower ("b" prefix, RFC 4648, no padding) → "bafkrei…"
 * so any IPFS node, gateway or pinning service produces the same identifier for the same bytes.
 */

import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';

export const CID_VERSION = 1;
export const CODEC_RAW = 0x55;
export const CODEC_DAG_JSON = 0x0129;
export const MH_SHA2_256 = 0x12;
export const SHA256_LENGTH = 32;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE32_LOOKUP: Record<string, number> = Object.fromEntries(
  [...BASE32_ALPHABET].map((c, i) => [c, i]),
);

export interface ParsedCID {
  readonly version: 1;
  readonly codec: number;
  readonly hashCode: number;
  readonly digest: Uint8Array;
  /** Binary CID (varint version ‖ varint codec ‖ multihash). */
  readonly bytes: Uint8Array;
}

export class CIDError extends Error {
  override readonly name = 'CIDError';
}

// ───────────────────────── varint (unsigned LEB128) ─────────────────────────

export function encodeVarint(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`varint must be a non-negative safe integer, got ${value}`);
  }
  const out: number[] = [];
  let n = value;
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return Uint8Array.from(out);
}

export function decodeVarint(bytes: Uint8Array, offset = 0): { value: number; length: number } {
  let value = 0;
  let factor = 1;
  let i = offset;
  for (;;) {
    const byte = bytes[i];
    if (byte === undefined) throw new CIDError('truncated varint');
    value += (byte & 0x7f) * factor;
    i += 1;
    if ((byte & 0x80) === 0) break;
    factor *= 0x80;
    if (i - offset > 9) throw new CIDError('varint too long');
  }
  return { value, length: i - offset };
}

// ───────────────────────────── base32 (RFC 4648) ─────────────────────────────

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  // trailing padding cut by a loop: /=+$/ backtracked quadratically on a long '=' run a peer could send
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end--;
  const clean = text.slice(0, end).toLowerCase();
  const out = new Uint8Array(Math.floor((clean.length * 5) / 8));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const ch of clean) {
    const v = BASE32_LOOKUP[ch];
    if (v === undefined) throw new CIDError(`invalid base32 character "${ch}"`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out[index++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  // one spelling per value: a whole spare character, or pad bits that are not zero, is another spelling
  if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) throw new CIDError('not canonical base32');
  return out;
}

// ──────────────────────────────── hex helpers ────────────────────────────────

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) throw new CIDError('invalid hex');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

// ─────────────────────────────────── hashing ───────────────────────────────────

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

/** Incremental SHA-256 for data that arrives in pieces (WebCrypto has no streaming digest). */
/** Node's native hasher when this runs in Node (13× the pure-JS speed); browsers keep the pure-JS one. */
type NodeHash = { update(piece: Uint8Array): unknown; digest(): Uint8Array };
const nodeCrypto = ((): { createHash(algo: 'sha256'): NodeHash } | null => {
  const p = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  try { return (p?.getBuiltinModule?.('node:crypto') as { createHash(algo: 'sha256'): NodeHash } | undefined) ?? null; } catch { return null; }
})();

export function createSha256(): { update(piece: Uint8Array): void; digest(): Promise<Uint8Array> } {
  if (nodeCrypto) {
    const n = nodeCrypto.createHash('sha256');
    return { update: (piece) => { n.update(piece); }, digest: async () => new Uint8Array(n.digest()) };
  }
  const h = nobleSha256.create();
  return { update: (piece) => { h.update(piece); }, digest: async () => h.digest() };
}

// ─────────────────────────────────── CID ────────────────────────────────────────

export function cidFromDigest(digest: Uint8Array, codec: number = CODEC_RAW): string {
  if (digest.length !== SHA256_LENGTH) throw new CIDError('digest must be 32 bytes (sha2-256)');
  const version = encodeVarint(CID_VERSION);
  const codecBytes = encodeVarint(codec);
  const bytes = new Uint8Array(version.length + codecBytes.length + 2 + digest.length);
  let o = 0;
  bytes.set(version, o); o += version.length;
  bytes.set(codecBytes, o); o += codecBytes.length;
  bytes[o++] = MH_SHA2_256;
  bytes[o++] = SHA256_LENGTH;
  bytes.set(digest, o);
  return 'b' + base32Encode(bytes);
}

/** CID of a raw block: sha2-256 over the exact bytes. */
export async function cidOf(data: Uint8Array, codec: number = CODEC_RAW): Promise<string> {
  return cidFromDigest(await sha256(data), codec);
}

/** Longer than any CID this network makes (59 characters for sha-256), with room for other hashes. */
export const MAX_CID_LENGTH = 128;

export function parseCID(cid: string): ParsedCID {
  if (typeof cid !== 'string' || cid.length < 2) throw new CIDError('empty CID');
  // a CIDv1 of a sha-256 block is 59 characters: a stranger's longer string is refused before any decoding
  if (cid.length > MAX_CID_LENGTH) throw new CIDError('CID too long');
  if (cid[0] !== 'b') throw new CIDError('only multibase base32 ("b…") CIDs are supported');
  const bytes = base32Decode(cid.slice(1));
  let o = 0;
  const version = decodeVarint(bytes, o); o += version.length;
  if (version.value !== CID_VERSION) throw new CIDError(`unsupported CID version ${version.value}`);
  const codec = decodeVarint(bytes, o); o += codec.length;
  const hashCode = decodeVarint(bytes, o); o += hashCode.length;
  const hashLen = decodeVarint(bytes, o); o += hashLen.length;
  if (hashCode.value !== MH_SHA2_256 || hashLen.value !== SHA256_LENGTH) {
    throw new CIDError('only sha2-256 multihashes are supported');
  }
  const digest = bytes.slice(o, o + hashLen.value);
  if (digest.length !== hashLen.value) throw new CIDError('truncated multihash');
  // one spelling per block: trailing bytes, overlong varints, uppercase or padded
  // base32 must not verify as a second identity for the same digest
  if (bytes.length !== o + hashLen.value) throw new CIDError('trailing bytes after multihash');
  for (const part of [version, codec, hashCode, hashLen]) {
    if (encodeVarint(part.value).length !== part.length) throw new CIDError('non-canonical varint');
  }
  if (cid !== 'b' + base32Encode(bytes)) throw new CIDError('non-canonical CID spelling');
  return { version: 1, codec: codec.value, hashCode: hashCode.value, digest, bytes };
}

export function isCID(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { parseCID(value); return true; } catch { return false; }
}

/** True when `data` hashes to `cid`. This is the whole trust model: bytes ⇔ identifier. */
export async function verifyBlock(data: Uint8Array, cid: string): Promise<boolean> {
  const parsed = parseCID(cid);
  return bytesEqual(await sha256(data), parsed.digest);
}

export function shortCID(cid: string, head = 10, tail = 6): string {
  return cid.length <= head + tail + 1 ? cid : `${cid.slice(0, head)}…${cid.slice(-tail)}`;
}
