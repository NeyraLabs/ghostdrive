import { describe, expect, it } from 'vitest';
import { chunk, chunkBoundaries, DEFAULT_CHUNKING, IPFS_LEAF_MAX, validateChunking } from '../chunker.js';

function randomBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

describe('content-defined chunking', () => {
  it('is deterministic and reassembles to the input', () => {
    const data = randomBytes(3 * 1024 * 1024);
    const a = chunk(data);
    const b = chunk(data);
    expect(a.map((c) => c.length)).toEqual(b.map((c) => c.length));
    const joined = new Uint8Array(data.length);
    let o = 0;
    for (const c of a) { joined.set(c, o); o += c.length; }
    expect(o).toBe(data.length);
    expect(Buffer.compare(joined, data)).toBe(0);
  });

  it('respects min/max and never exceeds the IPFS leaf size', () => {
    const data = randomBytes(5 * 1024 * 1024, 7);
    const parts = chunk(data);
    expect(parts.length).toBeGreaterThan(10);
    for (const [i, c] of parts.entries()) {
      expect(c.length).toBeLessThanOrEqual(IPFS_LEAF_MAX);
      if (i < parts.length - 1) expect(c.length).toBeGreaterThanOrEqual(DEFAULT_CHUNKING.min);
    }
    const avg = data.length / parts.length;
    expect(avg).toBeGreaterThan(DEFAULT_CHUNKING.avg / 3);
    expect(avg).toBeLessThan(DEFAULT_CHUNKING.max);
  });

  it('keeps most boundaries stable after an insertion (dedup property)', () => {
    const base = randomBytes(4 * 1024 * 1024, 3);
    const edited = new Uint8Array(base.length + 100);
    edited.set(base.subarray(0, 2_000_000), 0);
    edited.set(randomBytes(100, 99), 2_000_000);
    edited.set(base.subarray(2_000_000), 2_000_100);
    const before = new Set(chunkBoundaries(base).map((end, i, arr) => `${arr[i - 1] ?? 0}-${end}`));
    const afterEnds = chunkBoundaries(edited);
    // boundaries after the edit are shifted by 100; normalise back
    const after = new Set(afterEnds.map((end, i, arr) => {
      const start = arr[i - 1] ?? 0;
      const s = start >= 2_000_100 ? start - 100 : start;
      const e = end >= 2_000_100 ? end - 100 : end;
      return `${s}-${e}`;
    }));
    let common = 0;
    for (const k of before) if (after.has(k)) common++;
    expect(common / before.size).toBeGreaterThan(0.8);
  });

  it('handles empty and tiny inputs', () => {
    expect(chunkBoundaries(new Uint8Array(0))).toEqual([0]);
    expect(chunk(new Uint8Array(10)).length).toBe(1);
  });

  it('validates parameters', () => {
    expect(() => validateChunking({ min: 1024, avg: 3000, max: 4096 })).toThrow(/power of two/);
    expect(() => validateChunking({ min: 1024, avg: 4096, max: 1024 * 1024 })).toThrow(/IPFS-leaf/);
  });
});
