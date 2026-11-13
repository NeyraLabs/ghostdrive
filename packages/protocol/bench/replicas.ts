/**
 * Cost of unique replicas (src/replicas.ts): whitening throughput, and a hot pin's placement work with and without it.
 *   npx tsx bench/replicas.ts [MiB]
 */
import { cidOf } from '../src/cid.js';
import { planErasure } from '../src/erasure.js';
import { newReplicaNonce, replicaDealKey, replicaSetKey, whitenBlock, whitenShard } from '../src/replicas.js';
import { StorageTree } from '../src/storageProof.js';

const mib = Number(process.argv[2] ?? 64);
const BLOCK = 256 * 1024;
const blocks = Array.from({ length: Math.ceil((mib * 1024 * 1024) / BLOCK) }, (_, i) => {
  const b = new Uint8Array(BLOCK); crypto.getRandomValues(b.subarray(0, Math.min(BLOCK, 65536))); b[0] = i & 0xff; return b;
});
const setKey = replicaSetKey(new Uint8Array(32).fill(1), 'bench');
const t = async (f: () => Promise<unknown> | unknown): Promise<number> => { const s = performance.now(); await f(); return performance.now() - s; };
const rate = (ms: number) => `${(mib / (ms / 1000)).toFixed(0)} MiB/s`;

const key = replicaDealKey(setKey, 0, newReplicaNonce());
const xor = await t(() => { for (let i = 0; i < blocks.length; i++) whitenBlock(blocks[i]!, key, i); });
const cids = await t(() => Promise.all(blocks.map((b) => cidOf(b))));
const tree = await t(() => StorageTree.build(blocks));
const plan = await planErasure(blocks, 1, 2);
const shard = await t(async () => { const w = await whitenShard(blocks, key); await StorageTree.build(w.blocks); });
console.log(JSON.stringify({
  mib, blocks: blocks.length,
  chacha20Whiten: `${xor.toFixed(0)} ms (${rate(xor)})`,
  cidHash: `${cids.toFixed(0)} ms (${rate(cids)})`,
  storageTree: `${tree.toFixed(0)} ms (${rate(tree)})`,
  perDealPlain: `${tree.toFixed(0)} ms (tree only)`,
  perDealUnique: `${shard.toFixed(0)} ms (whiten + CIDs + tree)`,
  hotPinExtra: `${(3 * shard - 3 * tree).toFixed(0)} ms for 3 deals`,
  layoutBlocks: plan.layout.stripes.length,
}, null, 2));
