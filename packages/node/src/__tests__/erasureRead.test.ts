import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryBlockstore, blocksOf, bytesEqual, planErasure, readFile, shardBlocks } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';

const nodes: GhostNode[] = [];
async function spawn(): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(), fetchTimeoutMs: 1500,
  });
  nodes.push(n);
  return n;
}
afterAll(async () => { await Promise.all(nodes.map((n) => n.stop())); });

describe('reading an erasure-coded file', () => {
  it('the owner reads its file back after dropping every local block, with one shard lost everywhere', async () => {
    const owner = await spawn();
    const holders = [await spawn(), await spawn()];
    for (const h of holders) await h.dial(owner.addresses[0] as string);
    const data = new Uint8Array(randomBytes(500_000));
    const put = await owner.drive.putFile(data, { name: 'photos.tar', policy: 'random' });
    const cids = await blocksOf(owner.local, put.cap);
    const plan = await planErasure(await Promise.all(cids.map(async (c) => (await owner.local.get(c)) as Uint8Array)), 2, 1);
    for (const [cid, bytes] of plan.parityBlocks) await owner.local.put(cid, bytes);

    // Shard 0 (data) and shard 2 (parity) are held elsewhere; shard 1 only ever lived on the owner.
    for (const [h, index] of [[holders[0]!, 0], [holders[1]!, 2]] as const) {
      for (const cid of shardBlocks(plan.layout, index)) await h.local.put(cid, (await owner.local.get(cid))!);
    }
    for (const cid of [...cids, ...plan.parityBlocks.keys()]) await owner.local.delete(cid);

    owner.reader.addLayout(plan.layout);
    const back = await readFile(owner.reader, put.cap);
    expect(bytesEqual(back.bytes, data)).toBe(true);
    expect(owner.reader.repaired).toBeGreaterThan(0);
    // Rebuilt shard-1 blocks are kept locally again, so the next read does not need the stripe.
    for (const cid of shardBlocks(plan.layout, 1)) expect(await owner.local.has(cid)).toBe(true);
  }, 60_000);
});
