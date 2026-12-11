import { describe, expect, it } from 'vitest';
import { sha256 } from '../cid.js';
import {
  DEFAULT_CHALLENGES, MAX_CHALLENGES, MIN_CHALLENGES, SEGMENT_SIZE, StorageTree, answerEpoch, challengeIndex, segmentsOf,
  verifyEpoch, verifySegmentProof, mixBeacon, drandBeacon, fetchDrandSignature, DRAND_QUICKNET,
} from '../storageProof';
import { Drive } from '../drive';
import { KeyRing, randomBytes } from '../crypto';
import { MemoryBlockstore, VerifyingBlockstore } from '../blockstore';
import { blocksOf } from '../drive';
import { toHex } from '../cid';

/** Deterministic, non-periodic bytes (xorshift), so no two segments are equal by accident. */
function bytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

describe('segmentation', () => {
  it('starts every block on a new segment and pads the last one', () => {
    const segs = segmentsOf([bytes(SEGMENT_SIZE + 1), bytes(10)]);
    expect(segs).toHaveLength(3);
    expect(segs.every((s) => s.length === SEGMENT_SIZE)).toBe(true);
    expect(segs[1]?.subarray(1).every((b) => b === 0)).toBe(true);
  });
});

describe('storage tree', () => {
  it.each([1, 2, 3, 5, 7, 8, 9, 33])('every segment of a %i-segment tree proves against the root', async (n) => {
    const tree = await StorageTree.build([bytes(n * SEGMENT_SIZE)]);
    expect(tree.segmentCount).toBe(n);
    const c = tree.commitment();
    for (let i = 0; i < n; i++) expect(await verifySegmentProof(c, tree.prove(i))).toBe(true);
  });

  it('rejects a tampered segment, a wrong index, a forged path and a foreign root', async () => {
    const tree = await StorageTree.build([bytes(7 * SEGMENT_SIZE), bytes(3000, 2)]);
    const c = tree.commitment();
    const p = tree.prove(4);
    const flipped = p.segment.slice(0, -2) + (p.segment.endsWith('00') ? '01' : '00');
    expect(await verifySegmentProof(c, { ...p, segment: flipped })).toBe(false);
    expect(await verifySegmentProof(c, { ...p, index: 5 })).toBe(false);
    expect(await verifySegmentProof(c, { ...p, path: [...p.path, p.path[0] as string] })).toBe(false);
    expect(await verifySegmentProof(c, { ...p, path: p.path.slice(1) })).toBe(false);
    expect(await verifySegmentProof({ ...c, root: toHex(new Uint8Array(32)) }, p)).toBe(false);
    expect(await verifySegmentProof(c, { ...p, index: 999 })).toBe(false);
  });

  it('commits to the exact blocks of a Vault file (ciphertext only)', async () => {
    const store = new VerifyingBlockstore(new MemoryBlockstore());
    const drive = new Drive(store, await KeyRing.fromSignature(randomBytes(65)));
    const put = await drive.putFile(randomBytes(500_000), { name: 'dataset.bin' });
    const cids = await blocksOf(store, put.cap);
    const blocks = await Promise.all(cids.map(async (cid) => (await store.get(cid)) as Uint8Array));
    const tree = await StorageTree.build(blocks);
    expect(tree.segmentCount).toBeGreaterThan(400);
    expect(await verifySegmentProof(tree.commitment(), tree.prove(tree.segmentCount - 1))).toBe(true);
  });
});

describe('epoch challenges', () => {
  it('derives in-range indices deterministically from the beacon', async () => {
    const beacon = bytes(32, 9);
    const a = await challengeIndex(beacon, 7n, 3n, 0, 1000);
    expect(a).toBe(await challengeIndex(beacon, 7n, 3n, 0, 1000));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1000);
    expect(await challengeIndex(beacon, 7n, 4n, 0, 1_000_000)).not.toBe(await challengeIndex(beacon, 7n, 3n, 0, 1_000_000));
  });

  it('an honest provider passes; answers to other indices or another epoch do not', async () => {
    const tree = await StorageTree.build([bytes(100 * SEGMENT_SIZE)]);
    const c = tree.commitment();
    const beacon = bytes(32, 4);
    const proofs = await answerEpoch(tree, beacon, 1n, 0n);
    expect(await verifyEpoch(c, beacon, 1n, 0n, proofs)).toBe(true);
    expect(await verifyEpoch(c, beacon, 1n, 1n, proofs)).toBe(false);
    const other = await answerEpoch(tree, bytes(32, 5), 1n, 0n);
    expect(await verifyEpoch(c, beacon, 1n, 0n, other)).toBe(false);
  });

  it('uses DEFAULT_CHALLENGES unless the deal sets another count in [MIN, MAX]', async () => {
    const tree = await StorageTree.build([bytes(100 * SEGMENT_SIZE)]);
    const c = tree.commitment();
    const beacon = bytes(32, 6);
    expect(await answerEpoch(tree, beacon, 1n, 0n)).toHaveLength(DEFAULT_CHALLENGES);
    const two = await answerEpoch(tree, beacon, 1n, 0n, 2);
    expect(await verifyEpoch(c, beacon, 1n, 0n, two, 2)).toBe(true);
    expect(await verifyEpoch(c, beacon, 1n, 0n, two)).toBe(false); // wrong count for the default deal
    await expect(answerEpoch(tree, beacon, 1n, 0n, MIN_CHALLENGES - 1)).rejects.toThrow(RangeError);
    await expect(answerEpoch(tree, beacon, 1n, 0n, MAX_CHALLENGES + 1)).rejects.toThrow(RangeError);
  });

  it('catches a provider that dropped part of the data far more often at the default count', async () => {
    // A provider holding only the first half of the segments can answer a challenge only if its index is in that half.
    const tree = await StorageTree.build([bytes(256 * SEGMENT_SIZE)]);
    const held = (i: number) => i < tree.segmentCount / 2;
    let passed2 = 0;
    let passedDefault = 0;
    for (let e = 0n; e < 200n; e++) {
      const beacon = bytes(32, Number(e) + 100);
      const idx = async (n: number) => Promise.all(Array.from({ length: n }, (_, j) => challengeIndex(beacon, 1n, e, j, tree.segmentCount)));
      if ((await idx(2)).every(held)) passed2 += 1;
      if ((await idx(DEFAULT_CHALLENGES)).every(held)) passedDefault += 1;
    }
    expect(passed2).toBeGreaterThan(20);   // ≈ 25% of epochs
    expect(passedDefault).toBe(0);         // 0.5^32
  });
});

describe('drand beacon helpers', () => {
  it('mixBeacon is the block hash without drand and sha256(sig) alone with it (epochs in time need no block hash)', async () => {
    const blockHash = new Uint8Array(32).fill(7);
    const sig = new Uint8Array(48).fill(9);
    expect(await mixBeacon(blockHash)).toEqual(blockHash);
    expect(await mixBeacon(blockHash, new Uint8Array(0))).toEqual(blockHash);
    expect(await mixBeacon(blockHash, sig)).toEqual(await sha256(sig));
    expect(await drandBeacon(sig)).toEqual(await mixBeacon(blockHash, sig));
    await expect(mixBeacon(new Uint8Array(31))).rejects.toThrow(RangeError);
  });

  it('fetchDrandSignature falls back across relays and rejects a beacon for another round', async () => {
    const sigHex = 'ab'.repeat(48);
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (url.startsWith('https://down')) return new Response('', { status: 503 });
      if (url.startsWith('https://liar')) return Response.json({ round: 9, signature: sigHex });
      return Response.json({ round: 7, signature: sigHex });
    }) as unknown as typeof fetch;
    const got = await fetchDrandSignature(7n, { relays: ['https://down', 'https://liar', 'https://ok'], fetchImpl });
    expect(toHex(got)).toBe(sigHex);
    expect(calls.map((u) => u.split('/')[2])).toEqual(['down', 'liar', 'ok']);
    expect(calls[2]).toContain(`/${DRAND_QUICKNET.chainHash}/public/7`);
    await expect(fetchDrandSignature(7n, { relays: ['https://down'], fetchImpl })).rejects.toThrow(/503/);
  });
});

describe('challenge index bounds', () => {
  it('refuses values that would wrap in the packed layout instead of answering another challenge', async () => {
    const beacon = new Uint8Array(32).fill(7);
    await expect(challengeIndex(beacon, -1n, 0n, 0, 1000)).rejects.toThrow(RangeError);
    await expect(challengeIndex(beacon, 2n ** 256n, 0n, 0, 1000)).rejects.toThrow(RangeError);
    await expect(challengeIndex(beacon, 1n, -1n, 0, 1000)).rejects.toThrow(RangeError);
    await expect(challengeIndex(beacon, 1n, 2n ** 64n, 0, 1000)).rejects.toThrow(RangeError);
    await expect(challengeIndex(beacon, 1n, 0n, 256, 1000)).rejects.toThrow(RangeError);
    await expect(challengeIndex(beacon, 1n, 0n, -1, 1000)).rejects.toThrow(RangeError);
    expect(await challengeIndex(beacon, 2n ** 256n - 1n, 2n ** 64n - 1n, 255, 1000)).toBeGreaterThanOrEqual(0);
  });
});
