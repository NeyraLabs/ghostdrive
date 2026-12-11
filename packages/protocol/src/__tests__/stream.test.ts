import { describe, expect, it } from 'vitest';
import { chunk, chunkBoundaries, chunkStream, DEFAULT_CHUNKING } from '../chunker.js';
import { createSha256, sha256, bytesEqual } from '../cid.js';
import { KeyRing } from '../crypto.js';
import { Drive } from '../drive.js';
import { MemoryBlockstore } from '../blockstore.js';
import { readFile } from '../drive.js';

function bytes(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x & 0xff; }
  return out;
}

/** Splits `data` into pieces of the given sizes, cycling, so streams arrive at awkward boundaries. */
async function* pieces(data: Uint8Array, sizes: number[]): AsyncGenerator<Uint8Array> {
  let o = 0;
  for (let i = 0; o < data.length; i++) {
    const n = sizes[i % sizes.length]!;
    yield data.slice(o, o + n);
    o += n;
  }
}

async function collect(it: AsyncIterable<Uint8Array>): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe('chunkStream', () => {
  it('cuts exactly where chunk() cuts, whatever the input piece sizes', async () => {
    for (const n of [0, 1, 1000, 32 * 1024, DEFAULT_CHUNKING.max, DEFAULT_CHUNKING.max + 1, 3_000_017]) {
      const data = bytes(n, n + 1);
      const want = chunk(data).map((c) => Array.from(c.subarray(0, 4)).join(',') + ':' + c.length);
      for (const sizes of [[n || 1], [1], [4093, 65536, 7], [DEFAULT_CHUNKING.max], [1 << 20]]) {
        if (n > 200_000 && sizes[0] === 1) continue; // byte-at-a-time over megabytes is slow and adds nothing
        const got = (await collect(chunkStream(pieces(data, sizes)))).map((c) => Array.from(c.subarray(0, 4)).join(',') + ':' + c.length);
        expect(got, `n=${n} sizes=${sizes.join('/')}`).toEqual(want);
      }
      expect(chunkBoundaries(data).length).toBe(want.length);
    }
  });

  it('snapshots its parameters, so mutating them mid-stream cannot wedge it', async () => {
    const params = { min: 1024, avg: 4096, max: 8192 };
    const data = bytes(50_000, 11);
    const it = chunkStream(pieces(data, [data.length]), params)[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.done).toBe(false);
    params.max = 0;
    const chunks = [first.value as Uint8Array];
    for (let n = await it.next(); !n.done; n = await it.next()) chunks.push(n.value);
    expect(chunks.map((c) => c.length)).toEqual(chunk(data, { min: 1024, avg: 4096, max: 8192 }).map((c) => c.length));
  });
});

describe('createSha256', () => {
  it('equals the one-shot digest', async () => {
    const data = bytes(1_000_003);
    const h = createSha256();
    for await (const p of pieces(data, [1, 999, 65536])) h.update(p);
    expect(bytesEqual(await h.digest(), await sha256(data))).toBe(true);
  });
});

describe('Drive.putStream', () => {
  it('gives the same capability and manifest as putFile (convergent), and reads back', async () => {
    const keys = await KeyRing.fromSignature(new Uint8Array(65).fill(9));
    const a = new Drive(new MemoryBlockstore(), keys);
    const b = new Drive(new MemoryBlockstore(), keys);
    for (const n of [0, 5, 2_500_000]) {
      const data = bytes(n, 3);
      const whole = await a.putFile(data, { name: 'x.bin', policy: 'convergent' });
      const streamed = await b.putStream(() => pieces(data, [65536, 13]), { name: 'x.bin', policy: 'convergent' });
      expect(streamed.capString).toBe(whole.capString);
      expect(streamed.manifest).toEqual(whole.manifest);
      expect(bytesEqual((await readFile(b.store, streamed.capString)).bytes, data)).toBe(true);
    }
  });

  it('uses a two-level manifest for many chunks, like putFile', async () => {
    const keys = await KeyRing.fromSignature(new Uint8Array(65).fill(4));
    const data = bytes(1_500_000, 11);
    const opts = { chunking: { min: 1024, avg: 4096, max: 8192 }, maxRefsPerBlock: 64, policy: 'convergent' as const };
    const whole = await new Drive(new MemoryBlockstore(), keys).putFile(data, opts);
    const streamed = await new Drive(new MemoryBlockstore(), keys).putStream(() => pieces(data, [100_000]), opts);
    expect(whole.manifest.lists?.length).toBeGreaterThan(1);
    expect(streamed.capString).toBe(whole.capString);
  });

  it('refuses a source that changes between the two passes', async () => {
    const keys = await KeyRing.fromSignature(new Uint8Array(65).fill(5));
    let pass = 0;
    const drive = new Drive(new MemoryBlockstore(), keys);
    await expect(drive.putStream(() => pieces(bytes(pass++ === 0 ? 300_000 : 200_000), [65536]))).rejects.toThrow(/changed/);
  });

  it('reports byte progress and random-key files read back', async () => {
    const keys = await KeyRing.fromSignature(new Uint8Array(65).fill(6));
    const drive = new Drive(new MemoryBlockstore(), keys);
    const data = bytes(700_000, 2);
    const seen: number[] = [];
    const r = await drive.putStream(() => pieces(data, [50_000]), { policy: 'random', onProgress: (p) => { if (p.phase === 'encrypting') seen.push(p.done); } });
    expect(seen.at(-1)).toBe(data.length);
    expect(bytesEqual((await readFile(drive.store, r.capString)).bytes, data)).toBe(true);
  });
});
