import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsSnapshotStore } from '../backup.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

describe('FsSnapshotStore names', () => {
  it('refuses "." and "..", which name directories, not a snapshot file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gd-snap-'));
    dirs.push(root);
    const store = new FsSnapshotStore(join(root, 'docs'));
    for (const name of ['.', '..']) {
      await expect(store.write(name, new Uint8Array([1]))).rejects.toThrow(/bad snapshot name/);
      await expect(store.read(name)).rejects.toThrow(/bad snapshot name/);
    }
    // Nothing was left beside (or inside) the snapshot directory by the refused writes.
    expect(await readdir(root)).toEqual([]);
    // An ordinary name still round-trips.
    await store.write('head-notes_v1', new Uint8Array([1, 2, 3]));
    expect(await store.read('head-notes_v1')).toEqual(new Uint8Array([1, 2, 3]));
  });
});
