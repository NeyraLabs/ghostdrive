import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsSnapshotStore } from '../backup.js';

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'gd-backup-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('FsSnapshotStore.read', () => {
  it('returns undefined only when the snapshot is genuinely missing', async () => {
    const store = new FsSnapshotStore(dir);
    await expect(store.read('head')).resolves.toBeUndefined();
    await store.write('head', new Uint8Array([1, 2, 3]));
    await expect(store.read('head')).resolves.toEqual(new Uint8Array([1, 2, 3]));
  });

  it('rethrows non-ENOENT read errors instead of reporting the snapshot missing', async () => {
    const store = new FsSnapshotStore(dir);
    await mkdir(join(dir, 'head')); // reading a directory fails with EISDIR, not ENOENT
    await expect(store.read('head')).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
