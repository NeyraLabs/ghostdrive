/**
 * Origin Private File System (OPFS) block store for browsers: one file per block under
 * <root>/<2-char shard>/<cid>, the same layout as the node's FsBlockstore.
 *
 * It uses the async OPFS API on the main thread, so it needs no worker and no cross-origin isolation headers.
 * A `createWritable()` stream only replaces the file when it is closed, so a crash never leaves a half-written
 * block under a real CID. Wrap it in `VerifyingBlockstore` like any other local store.
 */

import { cidOf, parseCID } from './cid.js';
import type { Blockstore } from './blockstore.js';

/** The slice of the File System Access API this store uses. Lets tests pass an in-memory shim. */
export interface OpfsWritable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
export interface OpfsFileHandle {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; readonly size: number }>;
  createWritable(): Promise<OpfsWritable>;
}
export interface OpfsDirectoryHandle {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<OpfsDirectoryHandle | OpfsFileHandle>;
}

export const OPFS_BLOCKS_DIR = 'drive369_v3_blocks';

function isNotFound(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

/** The OPFS root, or undefined when this browser (or a private window) does not offer a writable one. */
export async function opfsRoot(): Promise<OpfsDirectoryHandle | undefined> {
  const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<unknown> } } }).navigator?.storage;
  if (typeof storage?.getDirectory !== 'function') return undefined;
  try {
    const root = (await storage.getDirectory()) as OpfsDirectoryHandle;
    // Probe a real write: some browsers expose getDirectory but not createWritable on the main thread.
    const probe = await root.getFileHandle('.drive369-probe', { create: true });
    if (typeof probe.createWritable !== 'function') return undefined;
    const w = await probe.createWritable();
    await w.write(new Uint8Array([1]));
    await w.close();
    return root;
  } catch {
    return undefined;
  }
}

export class OpfsBlockstore implements Blockstore {
  private readonly shards = new Map<string, Promise<OpfsDirectoryHandle>>();

  private constructor(private readonly dir: OpfsDirectoryHandle) {}

  /** Opens (creating if needed) the block directory under `root`. */
  static async open(root: OpfsDirectoryHandle, dirName = OPFS_BLOCKS_DIR): Promise<OpfsBlockstore> {
    return new OpfsBlockstore(await root.getDirectoryHandle(dirName, { create: true }));
  }

  private static shardOf(cid: string): string {
    parseCID(cid); // rejects anything that is not a CID, which also blocks odd file names
    return cid.slice(-3, -1);
  }

  private shard(name: string, create: boolean): Promise<OpfsDirectoryHandle> {
    const cached = this.shards.get(name);
    if (cached) return cached;
    const p = this.dir.getDirectoryHandle(name, { create });
    if (create) {
      this.shards.set(name, p);
      p.catch(() => this.shards.delete(name));
    }
    return p;
  }

  private async file(cid: string, create: boolean): Promise<OpfsFileHandle | undefined> {
    try {
      const dir = await this.shard(OpfsBlockstore.shardOf(cid), create);
      return await dir.getFileHandle(cid, { create });
    } catch (err) {
      if (!create && isNotFound(err)) return undefined;
      throw err;
    }
  }

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    if (await this.has(cid)) return; // content-addressed: same CID, same bytes
    const handle = await this.file(cid, true) as OpfsFileHandle;
    const w = await handle.createWritable();
    try {
      await w.write(bytes);
      await w.close();
    } catch (err) {
      await w.abort?.().catch(() => undefined);
      throw err;
    }
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    const handle = await this.file(cid, false);
    if (!handle) return undefined;
    const file = await handle.getFile();
    if (file.size === 0) return undefined; // created but never committed
    return new Uint8Array(await file.arrayBuffer());
  }

  async has(cid: string): Promise<boolean> {
    const handle = await this.file(cid, false);
    if (!handle) return false;
    return (await handle.getFile()).size > 0;
  }

  async delete(cid: string): Promise<void> {
    try {
      const dir = await this.shard(OpfsBlockstore.shardOf(cid), false);
      await dir.removeEntry(cid);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async *keys(): AsyncIterable<string> {
    for await (const shard of this.dir.values()) {
      if (shard.kind !== 'directory') continue;
      for await (const entry of shard.values()) {
        // Only a block in its own shard is a key: a stray file or a copy in the wrong shard is not a CID
        // this store can serve (get/has look in the CID's own shard), and yielding it breaks callers that
        // parse every key as a CID (migrateBlocks hands each key to the destination's has()). An empty
        // file was created but never committed; get/has already treat it as absent.
        if (entry.kind !== 'file' || entry.name.slice(-3, -1) !== shard.name) continue;
        try {
          parseCID(entry.name);
          if ((await entry.getFile()).size === 0) continue;
        } catch { continue; }
        yield entry.name;
      }
    }
  }
}

export interface MigrationReport {
  readonly copied: number;
  readonly present: number;
  /** CIDs whose stored bytes did not hash to their CID. They are not copied, and not deleted from the source. */
  readonly corrupt: readonly string[];
}

/**
 * Copies every block of `from` that `to` does not have yet, checking each one against its CID first.
 * Nothing is ever deleted from `from`: the old store stays as a fallback until the owner chooses to clear it.
 */
export async function migrateBlocks(
  from: Blockstore,
  to: Blockstore,
  onProgress?: (done: number) => void,
): Promise<MigrationReport> {
  let copied = 0; let present = 0; let done = 0;
  const corrupt: string[] = [];
  for await (const cid of from.keys()) {
    done += 1;
    if (await to.has(cid)) { present += 1; continue; }
    const bytes = await from.get(cid);
    if (!bytes) continue;
    if ((await cidOf(bytes)) !== cid) { corrupt.push(cid); continue; }
    await to.put(cid, bytes);
    copied += 1;
    if (done % 64 === 0) onProgress?.(done);
  }
  onProgress?.(done);
  return { copied, present, corrupt };
}

/**
 * A block store whose backend is chosen asynchronously (OPFS needs an async probe). Calls wait for it,
 * so callers can build everything else synchronously.
 */
export class DeferredBlockstore implements Blockstore {
  constructor(readonly ready: Promise<Blockstore>) {}
  async put(cid: string, bytes: Uint8Array): Promise<void> { return (await this.ready).put(cid, bytes); }
  async get(cid: string): Promise<Uint8Array | undefined> { return (await this.ready).get(cid); }
  async has(cid: string): Promise<boolean> { return (await this.ready).has(cid); }
  async delete(cid: string): Promise<void> { return (await this.ready).delete(cid); }
  async *keys(): AsyncIterable<string> { yield* (await this.ready).keys(); }
}
