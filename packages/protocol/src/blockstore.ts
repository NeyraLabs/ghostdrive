/**
 * Block stores. A block store maps CID → bytes and nothing else; it never sees keys or manifests.
 * `VerifyingBlockstore` wraps any store so that every byte read or written is checked against its CID.
 */

import { cidOf, verifyBlock, parseCID } from './cid.js';

export interface Blockstore {
  put(cid: string, bytes: Uint8Array): Promise<void>;
  get(cid: string): Promise<Uint8Array | undefined>;
  has(cid: string): Promise<boolean>;
  delete(cid: string): Promise<void>;
  keys(): AsyncIterable<string>;
  /** Moves a block whose bytes no longer match its CID out of the way (kept for inspection); stores without it delete. */
  quarantine?(cid: string): Promise<void>;
}

export class BlockVerificationError extends Error {
  override readonly name = 'BlockVerificationError';
  constructor(readonly cid: string, detail: string) {
    super(`block ${cid}: ${detail}`);
  }
}

export class MemoryBlockstore implements Blockstore {
  private readonly map = new Map<string, Uint8Array>();

  async put(cid: string, bytes: Uint8Array): Promise<void> { this.map.set(cid, bytes.slice()); }
  async get(cid: string): Promise<Uint8Array | undefined> { return this.map.get(cid)?.slice(); }
  async has(cid: string): Promise<boolean> { return this.map.has(cid); }
  async delete(cid: string): Promise<void> { this.map.delete(cid); }
  async *keys(): AsyncIterable<string> { yield* this.map.keys(); }
  get size(): number { return this.map.size; }
}

/** Verifies on both directions. Use it around every untrusted store (IndexedDB can be edited, peers lie). */
export class VerifyingBlockstore implements Blockstore {
  constructor(private readonly inner: Blockstore) {}

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    parseCID(cid);
    const actual = await cidOf(bytes);
    if (actual !== cid) throw new BlockVerificationError(cid, `bytes hash to ${actual}`);
    await this.inner.put(cid, bytes);
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    const bytes = await this.inner.get(cid);
    if (bytes === undefined) return undefined;
    if (!(await verifyBlock(bytes, cid))) {
      // A corrupt copy is worse than none: set it aside so the block reads as missing and is fetched again.
      await this.quarantine(cid).catch(() => undefined);
      throw new BlockVerificationError(cid, 'stored bytes do not match CID');
    }
    return bytes;
  }

  has(cid: string): Promise<boolean> { return this.inner.has(cid); }
  delete(cid: string): Promise<void> { return this.inner.delete(cid); }
  keys(): AsyncIterable<string> { return this.inner.keys(); }
  quarantine(cid: string): Promise<void> { return this.inner.quarantine ? this.inner.quarantine(cid) : this.inner.delete(cid); }
}

/** Reads from the first store that has the block, writes through to the first store. */
export class TieredBlockstore implements Blockstore {
  constructor(private readonly tiers: readonly Blockstore[]) {
    if (tiers.length === 0) throw new RangeError('at least one tier is required');
  }

  async put(cid: string, bytes: Uint8Array): Promise<void> {
    await (this.tiers[0] as Blockstore).put(cid, bytes);
  }

  async get(cid: string): Promise<Uint8Array | undefined> {
    for (const [i, tier] of this.tiers.entries()) {
      const bytes = await tier.get(cid).catch(() => undefined);
      if (bytes !== undefined) {
        if (i > 0) await (this.tiers[0] as Blockstore).put(cid, bytes).catch(() => undefined);
        return bytes;
      }
    }
    return undefined;
  }

  async has(cid: string): Promise<boolean> {
    for (const tier of this.tiers) if (await tier.has(cid).catch(() => false)) return true;
    return false;
  }

  async delete(cid: string): Promise<void> {
    await Promise.all(this.tiers.map((t) => t.delete(cid).catch(() => undefined)));
  }

  keys(): AsyncIterable<string> { return (this.tiers[0] as Blockstore).keys(); }
}

// ───────────────────────────── IndexedDB (browser) ─────────────────────────────

export const IDB_NAME = 'drive369_v3';
export const IDB_VERSION = 1;
export const IDB_STORE_BLOCKS = 'blocks';
export const IDB_STORE_INDEX = 'index';

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

export function openDatabase(name = IDB_NAME, version = IDB_VERSION): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is not available'));
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE_BLOCKS)) db.createObjectStore(IDB_STORE_BLOCKS);
      if (!db.objectStoreNames.contains(IDB_STORE_INDEX)) db.createObjectStore(IDB_STORE_INDEX);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
}

/** Minimal key/value table over one IndexedDB object store. */
export class IDBTable<T> {
  constructor(private readonly db: Promise<IDBDatabase>, private readonly store: string) {}

  private async tx(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.db).transaction(this.store, mode).objectStore(this.store);
  }

  async get(key: string): Promise<T | undefined> {
    return requestToPromise((await this.tx('readonly')).get(key)) as Promise<T | undefined>;
  }
  async put(key: string, value: T): Promise<void> {
    await requestToPromise((await this.tx('readwrite')).put(value, key));
  }
  async delete(key: string): Promise<void> {
    await requestToPromise((await this.tx('readwrite')).delete(key));
  }
  async has(key: string): Promise<boolean> {
    return (await requestToPromise((await this.tx('readonly')).count(key))) > 0;
  }
  async keys(): Promise<string[]> {
    return (await requestToPromise((await this.tx('readonly')).getAllKeys())).map(String);
  }
  /** Number of keys that start with `prefix` (a key range scan; values are not read). */
  async countPrefix(prefix: string): Promise<number> {
    // The successor of the prefix (its last non-\uffff unit, bumped) bounds every key that starts with it;
    // `${prefix}\uffff` would miss a key that continues past that unit, e.g. `${prefix}\uffffx`.
    let end = prefix.length;
    while (end > 0 && prefix.charCodeAt(end - 1) === 0xffff) end -= 1;
    const range = end === 0
      ? IDBKeyRange.lowerBound(prefix)
      : IDBKeyRange.bound(prefix, prefix.slice(0, end - 1) + String.fromCharCode(prefix.charCodeAt(end - 1) + 1), false, true);
    return requestToPromise((await this.tx('readonly')).count(range));
  }
  async values(): Promise<T[]> {
    return requestToPromise((await this.tx('readonly')).getAll()) as Promise<T[]>;
  }
}

export class IndexedDBBlockstore implements Blockstore {
  private readonly table: IDBTable<Uint8Array>;

  constructor(db: Promise<IDBDatabase> = openDatabase()) {
    this.table = new IDBTable<Uint8Array>(db, IDB_STORE_BLOCKS);
  }

  put(cid: string, bytes: Uint8Array): Promise<void> { return this.table.put(cid, bytes); }
  async get(cid: string): Promise<Uint8Array | undefined> {
    const v = await this.table.get(cid);
    return v === undefined ? undefined : new Uint8Array(v);
  }
  has(cid: string): Promise<boolean> { return this.table.has(cid); }
  delete(cid: string): Promise<void> { return this.table.delete(cid); }
  async *keys(): AsyncIterable<string> { yield* await this.table.keys(); }
}
