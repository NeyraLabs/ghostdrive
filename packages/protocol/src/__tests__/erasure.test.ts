import { describe, expect, it } from 'vitest';
import { KeyRing } from '../crypto.js';
import { MemoryBlockstore, VerifyingBlockstore, type Blockstore } from '../blockstore.js';
import { Drive, blocksOf, readFile } from '../drive.js';
import { ErasureBlockstore, encodeParity, planErasure, reconstructShards, repairStripe, shardBlocks } from '../erasure.js';

function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

/** Byte equality without vitest's slow deep compare on large arrays. */
function same(a: readonly Uint8Array[] | Uint8Array | undefined, b: readonly Uint8Array[] | Uint8Array | undefined): boolean {
  if (!a || !b) return a === b;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return a.length === b.length && a.every((x, i) => same(x, b[i]));
}

/** Every subset of {0..n-1} of size `size`. */
function* subsets(n: number, size: number, start = 0, acc: number[] = []): Generator<number[]> {
  if (acc.length === size) { yield acc; return; }
  for (let i = start; i < n; i++) yield* subsets(n, size, i + 1, [...acc, i]);
}

describe('Reed-Solomon over GF(256)', () => {
  it.each([[1, 1], [2, 1], [3, 3], [4, 2], [6, 3]])('k=%i m=%i: every loss of up to m shards is recovered exactly', (k, m) => {
    const data = Array.from({ length: k }, (_, i) => bytes(97, i + 1));
    const all = [...data, ...encodeParity(data, m)];
    for (let lost = 1; lost <= m; lost++) {
      for (const gone of subsets(k + m, lost)) {
        const shards = all.map((s, i) => (gone.includes(i) ? undefined : s));
        expect(same(reconstructShards(shards, k), all)).toBe(true);
      }
    }
  });

  it('RS(10,4): random loss patterns of 4 recover; 5 losses are refused', () => {
    const k = 10; const m = 4;
    const data = Array.from({ length: k }, (_, i) => bytes(1024, 100 + i));
    const all = [...data, ...encodeParity(data, m)];
    let seed = 7;
    for (let t = 0; t < 50; t++) {
      const gone = new Set<number>();
      while (gone.size < m) { seed = (seed * 1103515245 + 12345) >>> 0; gone.add(seed % (k + m)); }
      expect(same(reconstructShards(all.map((s, i) => (gone.has(i) ? undefined : s)), k), all)).toBe(true);
    }
    expect(() => reconstructShards(all.map((s, i) => (i < 5 ? undefined : s)), k)).toThrow(/need 10 shards/);
  });

  it('matches a known-answer vector (cross-checked with an independent bitwise GF(256) implementation)', () => {
    const d = [Uint8Array.of(1, 2, 3, 250), Uint8Array.of(4, 5, 6, 7), Uint8Array.of(9, 0, 255, 128)];
    expect(encodeParity(d, 2).map((p) => [...p])).toEqual([[255, 121, 253, 91], [108, 143, 152, 41]]);
  });

  it('parity is linear: zero data gives zero parity, and parity differs per row', () => {
    const zero = encodeParity([new Uint8Array(8), new Uint8Array(8)], 2);
    expect(zero.every((p) => p.every((b) => b === 0))).toBe(true);
    const p = encodeParity([Uint8Array.of(1), Uint8Array.of(0)], 3);
    expect(new Set(p.map((x) => x[0])).size).toBe(3);
  });

  it('rejects bad parameters and unequal shards', () => {
    expect(() => encodeParity([], 2)).toThrow(RangeError);
    expect(() => encodeParity([new Uint8Array(4)], 256)).toThrow(RangeError);
    expect(() => encodeParity([new Uint8Array(4), new Uint8Array(5)], 1)).toThrow(/equal length/);
  });
});

describe('stripes over ciphertext blocks', () => {
  it('plans k+m providers, each holding shard i of every stripe; a short last stripe is padded', async () => {
    const blocks = Array.from({ length: 7 }, (_, i) => bytes(200 + i * 13, i + 1)); // stripes of 3: 3, 3, 1
    const plan = await planErasure(blocks, 3, 2);
    expect(plan.layout.stripes).toHaveLength(3);
    expect(plan.placement).toHaveLength(5);
    expect(plan.placement[0]).toHaveLength(3);
    expect(plan.placement[2]).toHaveLength(2); // the last stripe has no third data block
    expect(plan.placement[3]).toHaveLength(3);
    expect(plan.parityBlocks.size).toBe(6);

    // Lose two providers' shards of the short stripe (its only data block and one parity) and rebuild.
    const last = plan.layout.stripes[2]!;
    const store = new Map<string, Uint8Array>([...plan.parityBlocks]);
    const rebuilt = await repairStripe(last, 3, async (cid) => (cid === last.data[0] || cid === last.parity[0] ? undefined : store.get(cid)));
    expect(same(rebuilt.get(last.data[0]!), blocks[6])).toBe(true);
  });

  it('shardBlocks lists exactly the placement of each provider and rejects bad indices', async () => {
    const plan = await planErasure(Array.from({ length: 7 }, (_, i) => bytes(150, i + 60)), 3, 2);
    for (let i = 0; i < 5; i++) expect(shardBlocks(plan.layout, i)).toEqual(plan.placement[i]);
    expect(() => shardBlocks(plan.layout, 5)).toThrow(RangeError);
    expect(() => shardBlocks(plan.layout, -1)).toThrow(RangeError);
  });

  it('ignores a tampered shard (CID mismatch) and still rebuilds from the honest ones', async () => {
    const blocks = Array.from({ length: 4 }, (_, i) => bytes(300, 40 + i));
    const plan = await planErasure(blocks, 4, 2);
    const s = plan.layout.stripes[0]!;
    const byCid = new Map<string, Uint8Array>([...plan.parityBlocks]);
    blocks.forEach((b, i) => byCid.set(s.data[i]!, b));
    const evil = Uint8Array.from(byCid.get(s.data[1]!)!); evil[0]! ^= 1;
    const rebuilt = await repairStripe(s, 4, async (cid) => (cid === s.data[0] ? undefined : cid === s.data[1] ? evil : byCid.get(cid)));
    expect(same(rebuilt.get(s.data[0]!), blocks[0])).toBe(true);
    expect(same(rebuilt.get(s.data[1]!), blocks[1])).toBe(true);
  });

  it('rebuilds from the first k shards to arrive and does not wait for slow or hung holders', async () => {
    const blocks = Array.from({ length: 10 }, (_, i) => bytes(500, 7 + i));
    const plan = await planErasure(blocks, 10, 4);
    const s = plan.layout.stripes[0]!;
    const byCid = new Map<string, Uint8Array>([...plan.parityBlocks]);
    blocks.forEach((b, i) => byCid.set(s.data[i]!, b));
    // four data holders never answer: the ten others (six data + four parity) are enough
    const hung = new Set(s.data.slice(0, 4));
    const t0 = Date.now();
    const rebuilt = await repairStripe(s, 10, (cid) => (hung.has(cid) ? new Promise<undefined>(() => {}) : Promise.resolve(byCid.get(cid))));
    expect(Date.now() - t0).toBeLessThan(2000);
    for (let i = 0; i < 10; i++) expect(same(rebuilt.get(s.data[i]!), blocks[i])).toBe(true);
  });
});

describe('ErasureBlockstore', () => {
  it('reads a whole file back after any 4 of 14 providers disappear (RS(10,4)), and not after 5', { timeout: 30_000 }, async () => {
    const source = new MemoryBlockstore();
    const keys = await KeyRing.fromRootMaterial(new Uint8Array(32).fill(3));
    const content = bytes(3 * 1024 * 1024, 9);
    const put = await new Drive(source, keys).putFile(content, { name: 'big.bin', policy: 'random' });
    const cids = await blocksOf(source, put.capString);
    const blocks = await Promise.all(cids.map(async (c) => (await source.get(c))!));
    const plan = await planErasure(blocks, 10, 4);

    // 14 providers, each with its own store holding its placement.
    const providers = plan.placement.map((list) => {
      const p = new Map<string, Uint8Array>();
      for (const cid of list) p.set(cid, plan.parityBlocks.get(cid) ?? blocks[cids.indexOf(cid)]!);
      return p;
    });
    const network = (down: Set<number>): Blockstore => {
      const local = new MemoryBlockstore();
      return {
        put: (c, b) => local.put(c, b),
        has: async (c) => (await local.has(c)) || providers.some((p, i) => !down.has(i) && p.has(c)),
        get: async (c) => (await local.get(c)) ?? providers.find((p, i) => !down.has(i) && p.has(c))?.get(c),
        delete: (c) => local.delete(c),
        keys: () => local.keys(),
      };
    };

    const survives = new ErasureBlockstore(network(new Set([0, 3, 7, 12])), [plan.layout]);
    expect(same((await readFile(survives, put.capString)).bytes, content)).toBe(true);
    expect(survives.repaired).toBeGreaterThan(0);

    const tooMany = new ErasureBlockstore(network(new Set([0, 1, 2, 3, 4])), [plan.layout]);
    await expect(readFile(tooMany, put.capString)).rejects.toThrow();
  });

  it('repairs a corrupt local copy instead of returning it (also behind VerifyingBlockstore)', async () => {
    const blocks = [bytes(64, 1), bytes(64, 2)];
    const plan = await planErasure(blocks, 2, 1);
    for (const wrap of [(s: Blockstore) => s, (s: Blockstore) => new VerifyingBlockstore(s)]) {
      const inner = new MemoryBlockstore();
      for (let i = 0; i < 2; i++) await inner.put(plan.layout.stripes[0]!.data[i]!, blocks[i]!);
      for (const [cid, b] of plan.parityBlocks) await inner.put(cid, b);
      const target = plan.layout.stripes[0]!.data[0]!;
      await inner.put(target, new Uint8Array(64).fill(9)); // corrupt copy under the right CID
      const store = new ErasureBlockstore(wrap(inner), [plan.layout]);
      expect(same(await store.get(target), blocks[0])).toBe(true);
      expect(same(await inner.get(target), blocks[0])).toBe(true); // repaired copy written back
    }
  });

  it('concurrent repairs of stripes sharing a first data CID do not join one job', async () => {
    const shared = bytes(64, 1);
    const planA = await planErasure([shared, bytes(64, 2)], 2, 1);
    const planB = await planErasure([shared, bytes(64, 3)], 2, 1);
    const inner = new MemoryBlockstore();
    await inner.put(planA.layout.stripes[0]!.data[0]!, shared);
    for (const plan of [planA, planB]) for (const [cid, b] of plan.parityBlocks) await inner.put(cid, b);
    const store = new ErasureBlockstore(inner, [planA.layout, planB.layout]);
    const [a, b] = await Promise.all([
      store.get(planA.layout.stripes[0]!.data[1]!),
      store.get(planB.layout.stripes[0]!.data[1]!),
    ]);
    expect(same(a, bytes(64, 2))).toBe(true);
    expect(same(b, bytes(64, 3))).toBe(true);
  });
});
