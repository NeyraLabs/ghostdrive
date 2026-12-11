import { afterAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsSnapshotStore } from '../backup.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

describe('FsSnapshotStore.write', () => {
  it('leaves no temp file behind when the rename fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-snapshot-tmp-'));
    dirs.push(dir);
    await mkdir(join(dir, 'head1')); // a directory where the snapshot file belongs: rename onto it fails
    const store = new FsSnapshotStore(dir);
    await expect(store.write('head1', new Uint8Array([1, 2, 3]))).rejects.toThrow();
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('still writes and reads a snapshot back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-snapshot-tmp-'));
    dirs.push(dir);
    const store = new FsSnapshotStore(dir);
    await store.write('head2', new Uint8Array([4, 5, 6]));
    expect(await store.read('head2')).toEqual(new Uint8Array([4, 5, 6]));
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
