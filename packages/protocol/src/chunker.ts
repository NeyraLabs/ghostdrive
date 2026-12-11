/**
 * Content-defined chunking (gear hash with FastCDC-style normalisation).
 *
 * Runs on plaintext so an edit in the middle of a file only changes the blocks around it.
 * The gear table is generated from a fixed xorshift32 seed, so boundaries are reproducible by any
 * implementation that follows this file — chunking is part of the protocol, not an implementation detail.
 *
 * Default sizes keep every block ≤ 256 KiB, the kubo leaf size, so `ipfs add --cid-version 1`
 * of a block yields exactly the raw CID we compute (no DAG-PB wrapper).
 */

export interface ChunkingParams {
  /** Minimum block size in bytes (no boundary is accepted before it). */
  readonly min: number;
  /** Target average block size in bytes. Must be a power of two. */
  readonly avg: number;
  /** Hard maximum plaintext chunk size (≤ MAX_PLAINTEXT_CHUNK so the encrypted block is ≤ 256 KiB). */
  readonly max: number;
}

export const IPFS_LEAF_MAX = 256 * 1024;
/** Bytes every encrypted block adds to its plaintext chunk: 12-byte IV + 16-byte GCM tag. */
export const BLOCK_OVERHEAD = 28;
/** Largest plaintext chunk whose encrypted block still fits in one IPFS leaf. */
export const MAX_PLAINTEXT_CHUNK = IPFS_LEAF_MAX - BLOCK_OVERHEAD;

export const DEFAULT_CHUNKING: ChunkingParams = Object.freeze({
  min: 32 * 1024,
  avg: 128 * 1024,
  max: MAX_PLAINTEXT_CHUNK,
});

export const CHUNKING_ALGO = 'gear-cdc-v1' as const;

const GEAR_SEED = 0x369_0369;

function buildGearTable(seed: number): Uint32Array {
  const table = new Uint32Array(256);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < 256; i++) {
    // xorshift32
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    table[i] = x;
  }
  return table;
}

const GEAR = buildGearTable(GEAR_SEED);

export function validateChunking(p: ChunkingParams): void {
  const pow2 = (n: number) => n > 0 && (n & (n - 1)) === 0;
  if (!Number.isInteger(p.min) || !Number.isInteger(p.avg) || !Number.isInteger(p.max)) throw new RangeError('chunking sizes must be integers');
  if (p.min < 1024) throw new RangeError('min chunk must be ≥ 1 KiB');
  if (!pow2(p.avg)) throw new RangeError('avg chunk must be a power of two');
  if (!(p.min < p.avg && p.avg <= p.max)) throw new RangeError('require min < avg ≤ max');
  if (p.max > MAX_PLAINTEXT_CHUNK) throw new RangeError(`max chunk must be ≤ ${MAX_PLAINTEXT_CHUNK} so encrypted blocks stay IPFS-leaf compatible`);
}

function masks(avg: number): { maskS: number; maskL: number } {
  const bits = Math.round(Math.log2(avg));
  // Normalisation level 2 (FastCDC): stricter mask before avg, looser after.
  const sBits = Math.min(bits + 2, 31);
  const lBits = Math.max(bits - 2, 1);
  return { maskS: (2 ** sBits - 1) >>> 0, maskL: (2 ** lBits - 1) >>> 0 };
}

/**
 * Returns the end offsets of each chunk (exclusive). The last offset is always `data.length`.
 * Empty input yields a single empty chunk `[0]` so that an empty file is still representable.
 */
export function chunkBoundaries(data: Uint8Array, params: ChunkingParams = DEFAULT_CHUNKING): number[] {
  validateChunking(params);
  const n = data.length;
  if (n === 0) return [0];
  const ends: number[] = [];
  let start = 0;
  while (start < n) {
    const cut = nextCut(data, start, n, params);
    ends.push(cut);
    start = cut;
  }
  return ends;
}

/**
 * End of the chunk that starts at `start` in data[0, n). Reads at most data[start, start + max): the cut never depends
 * on bytes further on, which is what lets chunkStream produce exactly chunkBoundaries' chunks.
 */
function nextCut(data: Uint8Array, start: number, n: number, params: ChunkingParams): number {
  const { min, avg, max } = params;
  const { maskS, maskL } = masks(avg);
  if (n - start <= min) return n;
  const limit = Math.min(start + max, n);
  const normal = Math.min(start + avg, limit);
  let hash = 0;
  let i = start + min;
  // Phase 1: strict mask until the average point.
  for (; i < normal; i++) {
    hash = ((hash << 1) + (GEAR[data[i] as number] as number)) >>> 0;
    if ((hash & maskS) === 0) return i + 1;
  }
  // Phase 2: relaxed mask until the hard limit.
  for (; i < limit; i++) {
    hash = ((hash << 1) + (GEAR[data[i] as number] as number)) >>> 0;
    if ((hash & maskL) === 0) return i + 1;
  }
  return limit;
}

/**
 * The same chunks as `chunk(concat(source))`, from a stream, holding at most about `max` + one input piece in memory.
 * An empty stream yields one empty chunk, like chunk() of an empty array. Yielded arrays are fresh copies.
 */
export async function* chunkStream(source: AsyncIterable<Uint8Array>, params: ChunkingParams = DEFAULT_CHUNKING): AsyncGenerator<Uint8Array> {
  // Snapshot the parameters: the stream holds them across awaits, so a caller mutating its object
  // mid-stream must not change the cuts (or wedge the loop below with a max of 0).
  const p: ChunkingParams = { min: params.min, avg: params.avg, max: params.max };
  validateChunking(p);
  let buf = new Uint8Array(0);
  let emitted = false;
  const take = (cut: number): Uint8Array => {
    const out = buf.slice(0, cut);
    buf = buf.slice(cut);
    emitted = true;
    return out;
  };
  for await (const piece of source) {
    if (piece.length === 0) continue;
    const next = new Uint8Array(buf.length + piece.length);
    next.set(buf);
    next.set(piece, buf.length);
    buf = next;
    // With at least `max` bytes buffered, the cut is the same whatever follows (nextCut reads < max bytes ahead).
    while (buf.length >= p.max) yield take(nextCut(buf, 0, buf.length > p.max ? Infinity : buf.length, p));
  }
  while (buf.length > 0) yield take(nextCut(buf, 0, buf.length, p));
  if (!emitted) yield new Uint8Array(0);
}

/** Splits `data` into content-defined chunks. Returned arrays are views into `data` (no copy). */
export function chunk(data: Uint8Array, params: ChunkingParams = DEFAULT_CHUNKING): Uint8Array[] {
  const ends = chunkBoundaries(data, params);
  const out: Uint8Array[] = [];
  let start = 0;
  for (const end of ends) {
    out.push(data.subarray(start, end));
    start = end;
  }
  return out;
}
