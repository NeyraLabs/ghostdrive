/**
 * Filesystem block store: one file per block under <root>/<2-char shard>/<cid>.
 * Writes are atomic (temp file + rename) so a crash never leaves a half-written block under a real CID.
 */

import { mkdir, readFile, rename, rm, stat, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseCID, type Blockstore } from '@ghostdrive/protocol';

export class FsBlockstore implements Blockstore {
  constructor(readonly root: string) {}

  private path(cid: string): string {
    parseCID(cid); // rejects anything that is not a CID, which also blocks path traversal
    const shard = cid.slice(-3, -1);
    return join(this.root, shard, cid);
  }

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    const file = this.path(cid);
    if (await this.has(cid)) return;
    const dir = join(file, '..');
    await mkdir(dir, { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, file);
    } finally {
      // A failed write or rename must not leave its temp copy behind: keys() ignores .tmp files, so
      // nothing would ever clean them up and each retry would leak another copy of the block.
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.path(cid)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  async has(cid: string): Promise<boolean> {
    try {
      // A directory at the block's path is not the block: counting it made put() a silent no-op
      // while get() threw EISDIR, so the block could never be stored or served.
      return (await stat(this.path(cid))).isFile();
    } catch {
      return false;
    }
  }

  async delete(cid: string): Promise<void> {
    await rm(this.path(cid), { force: true });
  }

  /** Moves a corrupt block to <repo>/quarantine/<cid>.<time>, out of the store, so the next read fetches it again. */
  async quarantine(cid: string): Promise<void> {
    const dir = join(this.root, '..', 'quarantine');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await rename(this.path(cid), join(dir, `${cid}.${Date.now()}`));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async *keys(): AsyncIterable<string> {
    let shards: string[];
    try { shards = await readdir(this.root); } catch { return; }
    for (const shard of shards) {
      let files: string[];
      try { files = await readdir(join(this.root, shard)); } catch { continue; }
      for (const f of files) if (!f.endsWith('.tmp')) yield f;
    }
  }

  async stats(): Promise<{ blocks: number; bytes: number }> {
    let blocks = 0;
    let bytes = 0;
    for await (const cid of this.keys()) {
      blocks += 1;
      try { bytes += (await stat(this.path(cid))).size; } catch { /* raced with delete */ }
    }
    return { blocks, bytes };
  }
}
