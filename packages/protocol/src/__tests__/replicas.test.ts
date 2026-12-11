import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { cidOf } from '../cid.js';
import { ErasureBlockstore, planErasure, shardBlocks } from '../erasure.js';
import {
  REPLICA_SCHEME, ReplicaBlockstore, newReplicaNonce, replicaDealKey, replicaSetKey, whitenBlock, whitenShard, type ReplicaRecord,
} from '../replicas.js';
import { StorageTree, answerEpoch, verifyEpoch } from '../storageProof.js';

function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 0xff; }
  return out;
}

const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
const root = new Uint8Array(32).fill(7);

/** A hot pin: RS(1,2) over a file of `n` blocks, every shard whitened for its own deal. */
async function hotPin(n = 5) {
  const blocks = Array.from({ length: n }, (_, i) => bytes(3000 + i * 17, i + 1));
  const plan = await planErasure(blocks, 1, 2);
  const store = new MemoryBlockstore();
  for (const b of blocks) await store.put(await cidOf(b), b);
  for (const [cid, b] of plan.parityBlocks) await store.put(cid, b);
  const setKey = replicaSetKey(root, 'set-1');
  const deals = await Promise.all([0, 1, 2].map(async (index) => {
    const plain = shardBlocks(plan.layout, index);
    const shard = await Promise.all(plain.map(async (c) => (await store.get(c))!));
    const nonce = newReplicaNonce();
    const key = replicaDealKey(setKey, index, nonce);
    const w = await whitenShard(shard, key);
    const record: ReplicaRecord = { v: 1, nonce, cids: w.cids };
    return { index, plain, shard, key, record, whitened: w.blocks };
  }));
  return { blocks, plan, setKey, deals };
}

describe('unique replicas (replicas.ts)', () => {
  it('derives keys deterministically, per set and per deal, and checks its inputs', () => {
    const a = replicaSetKey(root, 'set-1');
    expect(equal(a, replicaSetKey(root, 'set-1'))).toBe(true);
    expect(equal(a, replicaSetKey(root, 'set-2'))).toBe(false);
    const n = 'ab'.repeat(16);
    expect(equal(replicaDealKey(a, 0, n), replicaDealKey(a, 0, n))).toBe(true);
    expect(equal(replicaDealKey(a, 0, n), replicaDealKey(a, 1, n))).toBe(false);
    expect(equal(replicaDealKey(a, 0, n), replicaDealKey(a, 0, 'cd'.repeat(16)))).toBe(false);
    expect(() => replicaSetKey(new Uint8Array(16), 'x')).toThrow();
    expect(() => replicaDealKey(a, 0, 'nothex')).toThrow();
    expect(newReplicaNonce()).toMatch(/^[0-9a-f]{32}$/);
    expect(REPLICA_SCHEME).toBe('ghostdrive/replica/v1');
  });

  it('whitening is its own inverse and depends on the block position', () => {
    const key = replicaDealKey(replicaSetKey(root, 's'), 0, newReplicaNonce());
    const b = bytes(5000, 9);
    const w = whitenBlock(b, key, 3);
    expect(equal(w, b)).toBe(false);
    expect(equal(whitenBlock(w, key, 3), b)).toBe(true);
    expect(equal(whitenBlock(b, key, 4), w)).toBe(false);
  });

  it('a hot pin\'s three deals hold different bytes, though two of its plain shards are the same blocks', async () => {
    const { deals } = await hotPin();
    expect(deals[0]!.plain).toEqual(deals[1]!.plain); // RS(1,2): the first parity row is the identity
    const seen = new Set<string>();
    for (const d of deals) for (const cid of d.record.cids) seen.add(cid);
    expect(seen.size).toBe(deals.length * deals[0]!.record.cids.length);
    for (const d of deals) for (const cid of d.record.cids) expect(d.plain).not.toContain(cid);
    // the same shard offered twice (a replacement) gets new bytes too
    const again = await whitenShard(deals[0]!.shard, replicaDealKey(replicaSetKey(root, 'set-1'), 0, newReplicaNonce()));
    expect(again.cids.some((c, i) => c === deals[0]!.record.cids[i])).toBe(false);
  });

  it('a provider holding deal A\'s copy cannot answer deal B\'s challenges', async () => {
    const { deals } = await hotPin(8);
    const [a, b] = [deals[0]!, deals[1]!];
    const treeA = await StorageTree.build(a.whitened);
    const treeB = await StorageTree.build(b.whitened);
    expect(treeA.commitment().root).not.toBe(treeB.commitment().root);
    const beacon = new Uint8Array(32).fill(3);
    // honest: B's copy answers B's deal
    expect(await verifyEpoch(treeB.commitment(), beacon, 2n, 5n, await answerEpoch(treeB, beacon, 2n, 5n, 8), 8)).toBe(true);
    // A's copy (or the plain shard, which A's holder could unwhiten if it had k_A — it does not) fails B's deal
    expect(await verifyEpoch(treeB.commitment(), beacon, 2n, 5n, await answerEpoch(treeA, beacon, 2n, 5n, 8), 8)).toBe(false);
    const plainTree = await StorageTree.build(a.shard);
    expect(await verifyEpoch(treeB.commitment(), beacon, 2n, 5n, await answerEpoch(plainTree, beacon, 2n, 5n, 8), 8)).toBe(false);
  });

  it('any one deal\'s copy reads back the file', async () => {
    const { blocks, plan, deals } = await hotPin();
    for (const d of deals) {
      const net = new MemoryBlockstore(); // the network holds this deal's copy only
      for (let i = 0; i < d.record.cids.length; i++) await net.put(d.record.cids[i]!, d.whitened[i]!);
      const reader = new ErasureBlockstore(new ReplicaBlockstore(net, deals.map((x) => ({ plain: x.plain, record: x.record, dealKey: x.key }))), [plan.layout]);
      for (const b of blocks) expect(equal((await reader.get(await cidOf(b)))!, b)).toBe(true);
    }
  });

  it('rebuilds a lost deal\'s copy from another deal\'s (repair A → a fresh B)', async () => {
    const { plan, setKey, deals } = await hotPin();
    const net = new MemoryBlockstore();
    const a = deals[2]!; // the scaled parity shard: the other two are gone
    for (let i = 0; i < a.record.cids.length; i++) await net.put(a.record.cids[i]!, a.whitened[i]!);
    const rebuild = new ErasureBlockstore(new ReplicaBlockstore(net, [{ plain: a.plain, record: a.record, dealKey: a.key }]), [plan.layout]);
    const lost = deals[0]!;
    const shard = await Promise.all(lost.plain.map(async (c) => (await rebuild.get(c))!));
    for (let i = 0; i < shard.length; i++) expect(equal(shard[i]!, lost.shard[i]!)).toBe(true);
    const fresh = await whitenShard(shard, replicaDealKey(setKey, 0, newReplicaNonce()));
    expect(fresh.cids).not.toEqual(lost.record.cids);
  });

  it('ignores a copy that does not match its CID, or decodes to the wrong block', async () => {
    const { deals } = await hotPin(2);
    const d = deals[0]!;
    const net = new MemoryBlockstore();
    const bad = Uint8Array.from(d.whitened[0]!); bad[0]! ^= 1;
    await net.put(d.record.cids[0]!, bad); // MemoryBlockstore stores what it is given
    const r = new ReplicaBlockstore(net, [{ plain: d.plain, record: d.record, dealKey: d.key }]);
    expect(await r.get(d.plain[0]!)).toBeUndefined();
    // the right copy under a wrong key decodes to garbage, which the plain CID refuses
    const net2 = new MemoryBlockstore();
    await net2.put(d.record.cids[0]!, d.whitened[0]!);
    const wrong = new ReplicaBlockstore(net2, [{ plain: d.plain, record: d.record, dealKey: deals[1]!.key }]);
    expect(await wrong.get(d.plain[0]!)).toBeUndefined();
    expect(() => new ReplicaBlockstore(net, [{ plain: d.plain, record: { ...d.record, cids: [] }, dealKey: d.key }])).toThrow();
  });
});

describe('ReplicaBlockstore.has', () => {
  it('counts a whitened copy it can read back as holding the plain block', async () => {
    const { deals } = await hotPin(2);
    const d = deals[0]!;
    const net = new MemoryBlockstore();
    const reader = new ReplicaBlockstore(net, [{ plain: d.plain, record: d.record, dealKey: d.key }]);
    expect(await reader.has(d.plain[0]!)).toBe(false);
    await net.put(d.record.cids[0]!, d.whitened[0]!);
    expect(await reader.has(d.plain[0]!)).toBe(true);
    expect(equal((await reader.get(d.plain[0]!))!, d.shard[0]!)).toBe(true);
  });
});
