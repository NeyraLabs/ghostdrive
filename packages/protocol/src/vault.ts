/**
 * Local vault index: the user's private directory of read capabilities.
 * Entries are sealed with the KeyRing's index key, so names and caps are unreadable at rest.
 * Storage is a tiny KV abstraction (memory for tests, IndexedDB in the browser).
 */

import type { KeyRing} from './crypto.js';
import { base64urlDecode, base64urlEncode } from './crypto.js';
import { IDB_STORE_INDEX, IDBTable, openDatabase } from './blockstore.js';
import { parseCap } from './manifest.js';

const te = new TextEncoder();
const td = new TextDecoder();
/** AAD purpose prefix of a v2 index record; the storage key `keyId:cid` follows. */
const VAULT_RECORD_PURPOSE = 'vault-index/v2/';

export interface VaultEntry {
  readonly cid: string;
  readonly capString: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly chunks: number;
  readonly created: number;
  readonly pinned?: readonly string[];
}

interface SealedRecord {
  readonly keyId: string;
  readonly sealed: string;
  /** 2: sealed with its storage key (`keyId:cid`) bound as AAD. Absent: a v1 record (index AAD only). */
  readonly v?: 2;
  /** v2: the file's cid, already public as part of the storage key; lets `list` rebuild the AAD. */
  readonly cid?: string;
}

export interface VaultKV {
  get(key: string): Promise<SealedRecord | undefined>;
  put(key: string, value: SealedRecord): Promise<void>;
  delete(key: string): Promise<void>;
  values(): Promise<SealedRecord[]>;
  /** Optional: every record with its storage key, so `list` can refuse one filed under another file's key. */
  entries?(): Promise<readonly (readonly [string, SealedRecord])[]>;
  /** Optional: number of records whose key starts with `prefix`, without reading them. */
  countPrefix?(prefix: string): Promise<number>;
}

export class MemoryVaultKV implements VaultKV {
  private readonly map = new Map<string, SealedRecord>();
  async get(key: string): Promise<SealedRecord | undefined> { return this.map.get(key); }
  async put(key: string, value: SealedRecord): Promise<void> { this.map.set(key, value); }
  async delete(key: string): Promise<void> { this.map.delete(key); }
  async values(): Promise<SealedRecord[]> { return [...this.map.values()]; }
  async entries(): Promise<readonly (readonly [string, SealedRecord])[]> { return [...this.map.entries()]; }
  async countPrefix(prefix: string): Promise<number> { return [...this.map.keys()].filter((k) => k.startsWith(prefix)).length; }
}

export class IndexedDBVaultKV implements VaultKV {
  private readonly table: IDBTable<SealedRecord>;
  constructor(db: Promise<IDBDatabase> = openDatabase()) {
    this.table = new IDBTable<SealedRecord>(db, IDB_STORE_INDEX);
  }
  get(key: string): Promise<SealedRecord | undefined> { return this.table.get(key); }
  put(key: string, value: SealedRecord): Promise<void> { return this.table.put(key, value); }
  delete(key: string): Promise<void> { return this.table.delete(key); }
  values(): Promise<SealedRecord[]> { return this.table.values(); }
  async entries(): Promise<readonly (readonly [string, SealedRecord])[]> {
    const keys = await this.table.keys();
    const out: (readonly [string, SealedRecord])[] = [];
    for (const key of keys) {
      const rec = await this.table.get(key);
      if (rec) out.push([key, rec]);
    }
    return out;
  }
  countPrefix(prefix: string): Promise<number> { return this.table.countPrefix(prefix); }
}

export class VaultIndex {
  constructor(private readonly kv: VaultKV, private readonly keys: KeyRing) {}

  private key(cid: string): string { return `${this.keys.keyId}:${cid}`; }

  async add(entry: VaultEntry): Promise<void> {
    parseCap(entry.capString);
    const key = this.key(entry.cid);
    // v2: the record's storage key is bound as AAD, so two records' ciphertexts cannot be swapped between keys
    const sealed = await this.keys.sealBytes(te.encode(JSON.stringify(entry)), `${VAULT_RECORD_PURPOSE}${key}`);
    await this.kv.put(key, { keyId: this.keys.keyId, sealed: base64urlEncode(sealed), v: 2, cid: entry.cid });
  }

  async get(cid: string): Promise<VaultEntry | undefined> {
    const key = this.key(cid);
    const rec = await this.kv.get(key);
    if (!rec) return undefined;
    const entry = await this.open(rec, key);
    // a v1 record carries no binding: refuse one whose contents name another file (a swapped ciphertext)
    if (entry.cid !== cid) throw new Error('vault index record does not belong to this key');
    if (rec.v !== 2) await this.add(entry).catch(() => undefined); // upgrade to v2 on first read
    return entry;
  }

  private async open(rec: SealedRecord, key?: string): Promise<VaultEntry> {
    const bytes = base64urlDecode(rec.sealed);
    if (rec.v === 2) {
      if (!key) throw new Error('a v2 vault record is opened by its key');
      return JSON.parse(td.decode(await this.keys.openBytes(bytes, `${VAULT_RECORD_PURPOSE}${key}`))) as VaultEntry;
    }
    return this.keys.openJSON<VaultEntry>(bytes);
  }

  async remove(cid: string): Promise<void> { await this.kv.delete(this.key(cid)); }

  /** Number of entries sealed by this key ring. Cheap: it counts keys and decrypts nothing. */
  async count(): Promise<number> {
    if (this.kv.countPrefix) return this.kv.countPrefix(`${this.keys.keyId}:`);
    return (await this.kv.values()).filter((r) => r.keyId === this.keys.keyId).length;
  }

  /** Lists only entries sealed by this key ring; other wallets' entries on the same device stay opaque. */
  async list(): Promise<VaultEntry[]> {
    const out: VaultEntry[] = [];
    const rows: readonly (readonly [string | undefined, SealedRecord])[] = this.kv.entries
      ? await this.kv.entries()
      : (await this.kv.values()).map((rec) => [undefined, rec] as const);
    for (const [key, rec] of rows) {
      if (rec.keyId !== this.keys.keyId) continue;
      // A record filed under another key ring's prefix, or under a cid it does not name, is not listed:
      // `get` would refuse it, so `list` must not surface a file that cannot be opened by its cid.
      const keyCid = key === undefined ? undefined : key.startsWith(`${this.keys.keyId}:`) ? key.slice(this.keys.keyId.length + 1) : null;
      if (keyCid === null) continue;
      try {
        // a v2 record opens only under the storage key it was sealed for
        const entry = rec.v === 2 && rec.cid
          ? await this.open(rec, this.key(rec.cid))
          : await this.keys.openJSON<VaultEntry>(base64urlDecode(rec.sealed));
        if (rec.v === 2 && entry.cid !== rec.cid) continue;
        if (keyCid !== undefined && entry.cid !== keyCid) continue;
        out.push(entry);
      } catch { /* skip corrupt */ }
    }
    return out.sort((a, b) => b.created - a.created);
  }
}
