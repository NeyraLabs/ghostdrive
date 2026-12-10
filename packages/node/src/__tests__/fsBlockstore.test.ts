import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cidOf } from '@ghostdrive/protocol';
import { FsBlockstore } from '../fsBlockstore.js';

describe('FsBlockstore keys', () => {
  it('yields only blocks in their own shard, not stray or misplaced files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gd-fsblockstore-'));
    try {
      const store = new FsBlockstore(root);
      const bytes = new TextEncoder().encode('hello world');
      const cid = await cidOf(bytes);
      await store.put(cid, bytes);
      const shard = cid.slice(-3, -1);
      // A stray non-CID file beside the block, and a copy of the block in the wrong shard:
      // neither is a key this store can serve.
      await writeFile(join(root, shard, '.DS_Store'), 'junk');
      await mkdir(join(root, 'zz'), { recursive: true });
      await writeFile(join(root, 'zz', cid), bytes);

      const keys: string[] = [];
      for await (const key of store.keys()) keys.push(key);
      expect(keys).toEqual([cid]);
      expect(await store.stats()).toEqual({ blocks: 1, bytes: bytes.length });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
