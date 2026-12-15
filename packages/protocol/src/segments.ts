/**
 * Segments: many ciphertext blocks packed into one CARv1 file, which becomes one Filecoin piece (docs/PINNING.md,
 * cold tier). Filecoin Onchain Cloud charges per piece ($0.003) and per commit ($0.008) on top of storage, so a
 * 256 KiB block stored as its own piece would cost about $12 per GiB in fees alone; packed into segments of up to
 * 1 GiB the fees fall to a few cents per GiB. Blocks of many people share a segment: they are sealed, padded
 * ciphertext, so a segment links nothing to anyone.
 *
 * A segment is a plain CARv1 (one root: the first block), so any IPFS tool reads it, and a provider that indexes
 * CARs can serve each block by its CID. The index (`SegmentEntry`) records where each block's bytes sit, so one
 * block is read back with one HTTP Range request on the piece and checked against its CID.
 *
 * Limits come from the providers on the Calibration testnet: pieces of 1 MiB to 1 GiB on almost all of them. A
 * segment is padded to the minimum with one filler block and never built past SEGMENT_MAX_BYTES, which stays under
 * 1 GiB after Filecoin's fr32 padding (127/128).
 */

import { CODEC_RAW, base32Encode, cidOf, decodeVarint, encodeVarint, parseCID, verifyBlock } from './cid.js';

/** Smallest piece the providers accept. */
export const SEGMENT_MIN_BYTES = 1024 * 1024;
/** Largest segment: 1 GiB padded is 1,065,353,216 bytes raw; this leaves room for the CAR framing. */
export const SEGMENT_MAX_BYTES = 1_000_000_000;
/** Largest block a segment takes (protocol v3 blocks are at most 256 KiB; the filler may be up to the minimum). */
const MAX_BLOCK_BYTES = SEGMENT_MIN_BYTES;

export class SegmentError extends Error {
  constructor(message: string) { super(message); this.name = 'SegmentError'; }
}

/** Where one block's bytes sit in a segment: bytes [offset, offset + length). */
export interface SegmentEntry {
  readonly cid: string;
  readonly offset: number;
  readonly length: number;
}

export interface Segment {
  readonly bytes: Uint8Array;
  /** The packed blocks, in order; the filler is not listed. */
  readonly entries: readonly SegmentEntry[];
  /** Bytes of the packed blocks alone (what people are billed for), filler and framing excluded. */
  readonly payloadBytes: number;
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** dag-cbor {roots: [root], version: 1}: keys in canonical order (shorter first), the CID as tag 42 over 0x00 ‖ bytes. */
function carHeader(root: Uint8Array): Uint8Array {
  const cidBytes = new Uint8Array(1 + root.length);
  cidBytes.set(root, 1);
  if (cidBytes.length > 255) throw new SegmentError('root CID too long');
  const parts = [
    Uint8Array.of(0xa2),
    Uint8Array.of(0x65), utf8('roots'),
    Uint8Array.of(0x81, 0xd8, 0x2a, 0x58, cidBytes.length), cidBytes,
    Uint8Array.of(0x67), utf8('version'), Uint8Array.of(0x01),
  ];
  return concat(parts);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Bytes a block adds to a segment: its section's length varint, its binary CID and its data. */
export function sectionBytes(cid: string, length: number): number {
  const cidLen = parseCID(cid).bytes.length;
  return encodeVarint(cidLen + length).length + cidLen + length;
}

/**
 * Filler block sizes whose CAR sections add up to exactly `need` bytes. One filler usually does it, but at the
 * varint boundaries (need 129 or 16,386) no single section length lands on the target, so the padding is split
 * across two filler blocks instead of falling short of the providers' minimum.
 */
function fillerSizes(need: number): number[] {
  const exact = (section: number): number | null => {
    for (let v = 1; v <= 3; v++) {
      const fill = section - 36 - v;
      if (fill >= 1 && encodeVarint(36 + fill).length === v) return fill;
    }
    return null;
  };
  const one = exact(need);
  if (one !== null) return [one];
  for (let delta = 0; delta < 10; delta++) {
    for (const first of [Math.floor(need / 2) + delta, Math.floor(need / 2) - delta]) {
      const a = exact(first);
      const b = exact(need - first);
      if (a !== null && b !== null) return [a, b];
    }
  }
  throw new SegmentError(`cannot pad a segment by ${need} bytes`);
}

/**
 * Collects blocks for one segment. `add` returns false when the block would push the segment past `maxBytes`: the
 * caller builds this segment and starts the next one with that block. A block already added is accepted again
 * without growing the segment (dedup across people is impossible by design, within one person's blocks it is common).
 */
export class SegmentBuilder {
  private readonly blocks: { cid: string; bytes: Uint8Array }[] = [];
  private readonly seen = new Set<string>();
  private total = 0;
  private payload = 0;

  constructor(private readonly maxBytes: number = SEGMENT_MAX_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < SEGMENT_MIN_BYTES || maxBytes > SEGMENT_MAX_BYTES) {
      throw new SegmentError(`a segment holds ${SEGMENT_MIN_BYTES} to ${SEGMENT_MAX_BYTES} bytes`);
    }
  }

  /** Bytes the segment would have now (without the header and the filler). */
  get size(): number { return this.total; }
  get payloadBytes(): number { return this.payload; }
  get count(): number { return this.blocks.length; }
  has(cid: string): boolean { return this.seen.has(cid); }

  add(cid: string, bytes: Uint8Array): boolean {
    if (this.seen.has(cid)) return true;
    if (bytes.length === 0 || bytes.length > MAX_BLOCK_BYTES) throw new SegmentError(`a block holds 1 to ${MAX_BLOCK_BYTES} bytes`);
    if (parseCID(cid).codec !== CODEC_RAW) throw new SegmentError('segments hold raw blocks only');
    const grow = sectionBytes(cid, bytes.length);
    // 128 bytes of headroom for the header and the filler's own framing
    if (this.total + grow + 128 > this.maxBytes) return false;
    this.blocks.push({ cid, bytes });
    this.seen.add(cid);
    this.total += grow;
    this.payload += bytes.length;
    return true;
  }

  /** The segment's bytes and index; checks every block against its CID first, so a segment never carries a wrong one. */
  async build(): Promise<Segment> {
    const first = this.blocks[0];
    if (!first) throw new SegmentError('an empty segment');
    for (const b of this.blocks) {
      if (!(await verifyBlock(b.bytes, b.cid))) throw new SegmentError(`block ${b.cid} does not match its CID`);
    }
    const header = carHeader(parseCID(first.cid).bytes);
    const headLen = encodeVarint(header.length);
    const parts: Uint8Array[] = [headLen, header];
    const entries: SegmentEntry[] = [];
    let offset = headLen.length + header.length;
    for (const b of this.blocks) {
      const cidBytes = parseCID(b.cid).bytes;
      const len = encodeVarint(cidBytes.length + b.bytes.length);
      parts.push(len, cidBytes, b.bytes);
      offset += len.length + cidBytes.length;
      entries.push({ cid: b.cid, offset, length: b.bytes.length });
      offset += b.bytes.length;
    }
    if (offset < SEGMENT_MIN_BYTES) {
      // one filler block of zeros brings the segment to the providers' minimum, its own framing counted: a raw
      // CIDv1 is always 36 bytes, the length varint 1 to 3
      for (const fill of fillerSizes(SEGMENT_MIN_BYTES - offset)) {
        const filler = new Uint8Array(fill);
        const cidBytes = parseCID(await cidOf(filler)).bytes;
        parts.push(encodeVarint(cidBytes.length + filler.length), cidBytes, filler);
      }
    }
    return { bytes: concat(parts), entries, payloadBytes: this.payload };
  }
}

/** Every section of a segment (filler included), for repair and compaction; throws on a malformed CAR. */
export function parseSegment(bytes: Uint8Array): SegmentEntry[] {
  const head = decodeVarint(bytes, 0);
  let o = head.length + head.value;
  if (o > bytes.length) throw new SegmentError('truncated CAR header');
  const out: SegmentEntry[] = [];
  while (o < bytes.length) {
    const sec = decodeVarint(bytes, o);
    const start = o + sec.length;
    const end = start + sec.value;
    if (end > bytes.length) throw new SegmentError('truncated CAR section');
    const cid = readCid(bytes, start);
    out.push({ cid: cid.cid, offset: start + cid.length, length: end - start - cid.length });
    o = end;
  }
  return out;
}

/** A binary CIDv1 (raw, sha2-256) at `at`, as the base32 text form the protocol uses. */
function readCid(bytes: Uint8Array, at: number): { cid: string; length: number } {
  let o = at;
  for (let i = 0; i < 3; i++) o += decodeVarint(bytes, o).length; // version, codec, hash code
  const hashLen = decodeVarint(bytes, o);
  const length = o + hashLen.length + hashLen.value - at;
  const text = 'b' + base32Encode(bytes.subarray(at, at + length));
  parseCID(text); // throws on anything but CIDv1 sha2-256
  return { cid: text, length };
}

/** The HTTP Range header that reads one block from its piece (`Range: bytes=start-end`, end inclusive). */
export const segmentRange = (e: SegmentEntry): string => `bytes=${e.offset}-${e.offset + e.length - 1}`;

/** One block's bytes out of a segment (or out of exactly the range read), checked against its CID. */
export async function readSegmentBlock(e: SegmentEntry, bytes: Uint8Array, rangeOnly = false): Promise<Uint8Array> {
  const block = rangeOnly ? bytes : bytes.subarray(e.offset, e.offset + e.length);
  if (block.length !== e.length) throw new SegmentError(`expected ${e.length} bytes for ${e.cid}, got ${block.length}`);
  if (!(await verifyBlock(block, e.cid))) throw new SegmentError(`block ${e.cid} does not match its CID`);
  return block;
}

/**
 * Segments worth repacking: at least `threshold` of their payload belongs to blocks nobody keeps any more. Their
 * live blocks go into new segments, then the old pieces are deleted. Most dead first.
 */
export function compactionPlan(segments: readonly { id: string; payloadBytes: number; liveBytes: number }[], threshold = 0.5): string[] {
  if (!(threshold > 0 && threshold <= 1)) throw new SegmentError('threshold is a share between 0 and 1');
  return segments
    .filter((s) => s.payloadBytes > 0 && 1 - s.liveBytes / s.payloadBytes >= threshold)
    .sort((a, b) => (a.liveBytes / a.payloadBytes) - (b.liveBytes / b.payloadBytes))
    .map((s) => s.id);
}
