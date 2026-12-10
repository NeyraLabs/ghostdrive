import { describe, expect, it } from 'vitest';
import { cidOf } from '../cid.js';
import { MemoryBlockstore, VerifyingBlockstore, TieredBlockstore } from '../blockstore.js';
import { OpfsBlockstore, migrateBlocks, DeferredBlockstore, OPFS_BLOCKS_DIR } from '../opfsBlockstore.js';
import { MemDir } from './opfsShim.js';

const block = async (n: number) => { const b = new Uint8Array(300).fill(n); return { b, cid: await cidOf(b) }; };

describe('OpfsBlockstore', () => {
  it('puts, gets, lists and deletes blocks in sharded directories', async () => {
    const root = new MemDir();
    const store = await OpfsBlockstore.open(root);
    const { b, cid } = await block(1);
    expect(await store.has(cid)).toBe(false);
    expect(await store.get(cid)).toBeUndefined();
    await store.put(cid, b);
    expect(await store.has(cid)).toBe(true);
    expect(await store.get(cid)).toEqual(b);
    const keys: string[] = [];
    for await (const k of store.keys()) keys.push(k);
    expect(keys).toEqual([cid]);
    await store.delete(cid);
    expect(await store.has(cid)).toBe(false);
    await store.delete(cid); // deleting twice is fine
  });

  it('keys yields only blocks in their own shard, not stray, misplaced or uncommitted files', async () => {
    const root = new MemDir();
    const store = await OpfsBlockstore.open(root);
    const { b, cid } = await block(8);
    await store.put(cid, b);
    const blocks = await root.getDirectoryHandle(OPFS_BLOCKS_DIR);
    const shard = await blocks.getDirectoryHandle(cid.slice(-3, -1));
    const stray = await shard.getFileHandle('.DS_Store', { create: true });
    const w = await stray.createWritable(); await w.write(new Uint8Array([1])); await w.close();
    const wrong = await blocks.getDirectoryHandle('zz', { create: true });
    const copy = await wrong.getFileHandle(cid, { create: true });
    const w2 = await copy.createWritable(); await w2.write(b); await w2.close();
    const empty = await block(9);
    const emptyShard = await blocks.getDirectoryHandle(empty.cid.slice(-3, -1), { create: true });
    await emptyShard.getFileHandle(empty.cid, { create: true }); // created, never committed
    const keys: string[] = [];
    for await (const k of store.keys()) keys.push(k);
    expect(keys).toEqual([cid]);
  });

  it('rejects names that are not CIDs', async () => {
    const store = await OpfsBlockstore.open(new MemDir());
    await expect(store.put('../etc/passwd', new Uint8Array(1))).rejects.toThrow();
  });

  it('is caught by VerifyingBlockstore when a file is tampered with', async () => {
    const root = new MemDir();
    const store = await OpfsBlockstore.open(root);
    const { b, cid } = await block(2);
    await store.put(cid, b);
    await store.delete(cid);
    await store.put(cid, new Uint8Array(300).fill(9)); // raw store accepts anything
    await expect(new VerifyingBlockstore(store).get(cid)).rejects.toThrow(/do not match/);
  });
});

describe('migrateBlocks', () => {
  it('copies verified blocks, skips corrupt ones and deletes nothing from the source', async () => {
    const from = new MemoryBlockstore();
    const a = await block(3); const c = await block(4); const bad = await block(5);
    await from.put(a.cid, a.b); await from.put(c.cid, c.b);
    await from.put(bad.cid, new Uint8Array(300).fill(6)); // stored bytes do not match the CID
    const to = await OpfsBlockstore.open(new MemDir());
    await to.put(c.cid, c.b);
    const report = await migrateBlocks(from, to);
    expect(report).toEqual({ copied: 1, present: 1, corrupt: [bad.cid] });
    expect(await to.get(a.cid)).toEqual(a.b);
    expect(await to.has(bad.cid)).toBe(false);
    expect(from.size).toBe(3);
  });

  it('works behind a deferred backend and a tier with the old store as fallback', async () => {
    const old = new MemoryBlockstore();
    const a = await block(7);
    await old.put(a.cid, a.b);
    const opfs = OpfsBlockstore.open(new MemDir());
    const store = new DeferredBlockstore(opfs.then((o) => new TieredBlockstore([o, old])));
    expect(await store.get(a.cid)).toEqual(a.b); // served from the fallback, copied up on read
    expect(await (await opfs).has(a.cid)).toBe(true);
  });
});
