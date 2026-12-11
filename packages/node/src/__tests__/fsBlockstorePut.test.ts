import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cidOf } from '@ghostdrive/protocol';
import { FsBlockstore } from '../fsBlockstore.js';

describe('FsBlockstore put/has', () => {
  it('a directory at the block path is not the block, and a failed put leaves no temp file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gd-fsblockstore-put-'));
    try {
      const store = new FsBlockstore(root);
      const bytes = new TextEncoder().encode('hello world');
      const cid = await cidOf(bytes);
      const shard = join(root, cid.slice(-3, -1));
      await mkdir(join(shard, cid), { recursive: true }); // something else squats the block's path

      expect(await store.has(cid)).toBe(false);
      await expect(store.put(cid, bytes)).rejects.toThrow();
      expect((await readdir(shard)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      await rm(join(shard, cid), { recursive: true });
      await store.put(cid, bytes);
      expect(await store.has(cid)).toBe(true);
      expect(await store.get(cid)).toEqual(bytes);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
