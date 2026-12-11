/**
 * Encrypted local query index for the Vault. SQLite (Wasm) runs in memory; at rest there is only one sealed
 * snapshot per key ring, so file names, types and capabilities are never stored in clear text.
 *
 *   unlock:  read sealed snapshot → one AES-GCM open → sqlite3_deserialize → query
 *   change:  write rows → (debounced) sqlite3_js_db_export → seal → write snapshot
 *
 * The index is derived data. `VaultIndex` (one sealed record per file) stays the source of truth, and
 * `rebuild()` recreates the index from it whenever the snapshot is missing, corrupt or out of date.
 * The SQLite module is passed in, so this file has no runtime dependency on it and the browser can load it lazily.
 */

import type { Database, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import type { KeyRing } from './crypto.js';
import type { VaultEntry } from './vault.js';
import { IDB_STORE_INDEX, IDBTable, openDatabase } from './blockstore.js';
import type { OpfsDirectoryHandle } from './opfsBlockstore.js';

/** Bumped when the schema changes; an older snapshot is then ignored and rebuilt. */
export const LOCAL_INDEX_SCHEMA = 2;
const SNAPSHOT_PURPOSE = 'local-index/v1';
const PERSIST_DELAY_MS = 400;

const SCHEMA = `
  PRAGMA user_version = ${LOCAL_INDEX_SCHEMA};
  CREATE TABLE files (
    cid TEXT PRIMARY KEY, cap TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
    size INTEGER NOT NULL, chunks INTEGER NOT NULL, created INTEGER NOT NULL, pinned TEXT
  );
  CREATE INDEX files_created ON files(created DESC);
  CREATE VIRTUAL TABLE files_fts USING fts5(name, content='files', content_rowid='rowid', tokenize='trigram');
  CREATE TRIGGER files_ai AFTER INSERT ON files BEGIN
    INSERT INTO files_fts(rowid, name) VALUES (new.rowid, new.name);
  END;
  CREATE TRIGGER files_ad AFTER DELETE ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
  END;
  CREATE TRIGGER files_au AFTER UPDATE ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
    INSERT INTO files_fts(rowid, name) VALUES (new.rowid, new.name);
  END;
  CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, content='notes', content_rowid='rowid', tokenize='trigram');
  CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;
  CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
  END;
`;

/** A note as the index sees it. The Automerge notes document is the source of truth. */
export interface IndexedNote {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly updated: number;
}

// ───────────────────────────── snapshot storage ─────────────────────────────

/** Where the sealed snapshot lives. It only ever sees ciphertext. */
export interface SnapshotStore {
  read(name: string): Promise<Uint8Array | undefined>;
  write(name: string, bytes: Uint8Array): Promise<void>;
}

export class MemorySnapshotStore implements SnapshotStore {
  readonly files = new Map<string, Uint8Array>();
  async read(name: string): Promise<Uint8Array | undefined> { return this.files.get(name)?.slice(); }
  async write(name: string, bytes: Uint8Array): Promise<void> { this.files.set(name, bytes.slice()); }
}

export class OpfsSnapshotStore implements SnapshotStore {
  constructor(private readonly root: OpfsDirectoryHandle, private readonly dirName = 'drive369_v3_index') {}
  private dir(): Promise<OpfsDirectoryHandle> { return this.root.getDirectoryHandle(this.dirName, { create: true }); }

  async read(name: string): Promise<Uint8Array | undefined> {
    try {
      const file = await (await (await this.dir()).getFileHandle(name)).getFile();
      return file.size === 0 ? undefined : new Uint8Array(await file.arrayBuffer());
    } catch {
      return undefined;
    }
  }

  async write(name: string, bytes: Uint8Array): Promise<void> {
    const w = await (await (await this.dir()).getFileHandle(name, { create: true })).createWritable();
    await w.write(bytes);
    await w.close(); // the file is replaced atomically on close
  }
}

/** Fallback when OPFS is unavailable: a separate IndexedDB database, so the block/index stores are untouched. */
export class IDBSnapshotStore implements SnapshotStore {
  private readonly table: IDBTable<Uint8Array>;
  constructor(db: Promise<IDBDatabase> = openDatabase('drive369_v3_snapshots')) {
    this.table = new IDBTable<Uint8Array>(db, IDB_STORE_INDEX);
  }
  async read(name: string): Promise<Uint8Array | undefined> {
    const v = await this.table.get(name);
    return v === undefined ? undefined : new Uint8Array(v);
  }
  write(name: string, bytes: Uint8Array): Promise<void> { return this.table.put(name, bytes); }
}

// ───────────────────────────── index ─────────────────────────────

export interface ListOptions {
  /** Substring of the file name (case-insensitive). Empty lists everything. */
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface LocalIndexOptions {
  readonly keys: KeyRing;
  readonly store: SnapshotStore;
  readonly sqlite: Sqlite3Static;
  /** Called when a background snapshot write fails; the in-memory index stays correct. */
  readonly onPersistError?: (err: unknown) => void;
}

type Row = Record<string, unknown>;

function rowToEntry(r: Row): VaultEntry {
  const pinned = typeof r.pinned === 'string' ? (JSON.parse(r.pinned) as string[]) : undefined;
  return {
    cid: String(r.cid), capString: String(r.cap), name: String(r.name), mime: String(r.mime),
    size: Number(r.size), chunks: Number(r.chunks), created: Number(r.created),
    ...(pinned && pinned.length > 0 ? { pinned } : {}),
  };
}

/**
 * Case folding for the substring scan below 3 characters. SQLite LIKE (and lower()) fold ASCII only, so a short
 * non-ASCII query like 'äp' would miss 'Äpfel.txt'; the trigram index above that length folds Unicode already.
 * Registered as the SQL function fold_case on every connection; instr() then does a literal substring test,
 * so LIKE wildcards in the query need no escaping.
 */
const foldCase = (v: unknown): unknown => (typeof v === 'string' ? v.toLowerCase() : v);

export class LocalIndex {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;

  private constructor(
    private readonly db: Database,
    private readonly opts: LocalIndexOptions,
    /** True when the index came from a snapshot; false when it is new and should be rebuilt from VaultIndex. */
    readonly restored: boolean,
) {
    db.createFunction('fold_case', (_ctx, v) => foldCase(v) as string);
  }

  static snapshotName(keys: KeyRing): string { return `index-${keys.keyId}.sealed`; }

  /** Opens the index from its sealed snapshot, or creates an empty one (restored = false) if that fails. */
  static async open(opts: LocalIndexOptions): Promise<LocalIndex> {
    const { sqlite, keys, store } = opts;
    const sealed = await store.read(LocalIndex.snapshotName(keys)).catch(() => undefined);
    if (sealed) {
      let plain: Uint8Array | undefined;
      let db: Database | undefined;
      try {
        plain = await keys.openBytes(sealed, SNAPSHOT_PURPOSE);
        db = new sqlite.oo1.DB(':memory:');
        const ptr = sqlite.wasm.allocFromTypedArray(plain);
        const flags = sqlite.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite.capi.SQLITE_DESERIALIZE_RESIZEABLE;
        const rc = sqlite.capi.sqlite3_deserialize(db.pointer as number, 'main', ptr, plain.length, plain.length, flags);
        if (rc !== 0) throw new Error(`sqlite3_deserialize failed (${rc})`);
        if (Number(db.selectValue('PRAGMA user_version')) !== LOCAL_INDEX_SCHEMA) throw new Error('old schema');
        db.selectValue('SELECT count(*) FROM files'); // fails fast on a damaged image
        return new LocalIndex(db, opts, true);
      } catch {
        db?.close();
      } finally {
        plain?.fill(0);
      }
    }
    const db = new sqlite.oo1.DB(':memory:');
    db.exec(SCHEMA);
    return new LocalIndex(db, opts, false);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('local index is closed');
  }

  count(query = ''): number {
    this.assertOpen();
    const q = query.trim();
    if (!q) return Number(this.db.selectValue('SELECT count(*) FROM files'));
    if (q.length >= 3) {
      return Number(this.db.selectValue('SELECT count(*) FROM files_fts WHERE files_fts MATCH ?', [`"${q.replace(/"/g, '""')}"`]));
    }
    return Number(this.db.selectValue('SELECT count(*) FROM files WHERE instr(fold_case(name), fold_case(?)) > 0', [q]));
  }

  /** Newest first. Name search uses the trigram index from 3 characters, a substring scan below that. */
  list(opts: ListOptions = {}): VaultEntry[] {
    this.assertOpen();
    const q = (opts.query ?? '').trim();
    const limit = Math.max(0, Math.floor(opts.limit ?? 200));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    let rows: Row[];
    if (!q) {
      rows = this.db.selectObjects('SELECT * FROM files ORDER BY created DESC, cid LIMIT ? OFFSET ?', [limit, offset]);
    } else if (q.length >= 3) {
      rows = this.db.selectObjects(
        `SELECT f.* FROM files_fts JOIN files f ON f.rowid = files_fts.rowid
         WHERE files_fts MATCH ? ORDER BY f.created DESC, f.cid LIMIT ? OFFSET ?`,
        [`"${q.replace(/"/g, '""')}"`, limit, offset],
      );
    } else {
      rows = this.db.selectObjects(
        'SELECT * FROM files WHERE instr(fold_case(name), fold_case(?)) > 0 ORDER BY created DESC, cid LIMIT ? OFFSET ?',
        [q, limit, offset],
      );
    }
    return rows.map(rowToEntry);
  }

  get(cid: string): VaultEntry | undefined {
    this.assertOpen();
    const rows = this.db.selectObjects('SELECT * FROM files WHERE cid = ?', [cid]);
    return rows[0] ? rowToEntry(rows[0]) : undefined;
  }

  upsert(entries: readonly VaultEntry[]): void {
    this.assertOpen();
    if (entries.length === 0) return;
    this.db.transaction((db) => {
      const stmt = db.prepare(
        `INSERT INTO files (cid, cap, name, mime, size, chunks, created, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cid) DO UPDATE SET cap = excluded.cap, name = excluded.name, mime = excluded.mime,
           size = excluded.size, chunks = excluded.chunks, created = excluded.created, pinned = excluded.pinned`,
      );
      try {
        for (const e of entries) {
          stmt.bind([e.cid, e.capString, e.name, e.mime, e.size, e.chunks, e.created, e.pinned?.length ? JSON.stringify(e.pinned) : null]);
          stmt.step();
          stmt.reset(true);
        }
      } finally {
        stmt.finalize();
      }
    });
    this.schedulePersist();
  }

  remove(cid: string): void {
    this.assertOpen();
    this.db.exec({ sql: 'DELETE FROM files WHERE cid = ?', bind: [cid] });
    this.schedulePersist();
  }

  /** Replaces all note rows with `notes` (called after every change to the notes document). */
  replaceNotes(notes: readonly IndexedNote[]): void {
    this.assertOpen();
    this.db.transaction((db) => {
      db.exec('DELETE FROM notes');
      const stmt = db.prepare('INSERT INTO notes (id, title, body, updated) VALUES (?, ?, ?, ?)');
      try {
        for (const n of notes) { stmt.bind([n.id, n.title, n.body, n.updated]); stmt.step(); stmt.reset(true); }
      } finally {
        stmt.finalize();
      }
    });
    this.schedulePersist();
  }

  /**
   * Updates only the notes that changed and drops the ones gone, in one transaction: after a save the index does the
   * work of one page, not of the whole vault (replaceNotes stays for the first fill).
   */
  syncNotes(changed: readonly IndexedNote[], removed: readonly string[]): void {
    if (!changed.length && !removed.length) return;
    this.assertOpen();
    this.db.transaction((db) => {
      const del = db.prepare('DELETE FROM notes WHERE id = ?');
      const ins = db.prepare('INSERT INTO notes (id, title, body, updated) VALUES (?, ?, ?, ?)');
      try {
        for (const id of [...removed, ...changed.map((n) => n.id)]) { del.bind([id]); del.step(); del.reset(true); }
        for (const n of changed) { ins.bind([n.id, n.title, n.body, n.updated]); ins.step(); ins.reset(true); }
      } finally {
        del.finalize(); ins.finalize();
      }
    });
    this.schedulePersist();
  }

  /** Ids of notes whose title or body contains `query`, most recently updated first. */
  searchNotes(query: string, limit = 200): string[] {
    this.assertOpen();
    const q = query.trim();
    const rows = q.length >= 3
      ? this.db.selectObjects(
        `SELECT n.id FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ? ORDER BY n.updated DESC LIMIT ?`, [`"${q.replace(/"/g, '""')}"`, limit])
      : this.db.selectObjects(
        'SELECT id FROM notes WHERE instr(fold_case(title), fold_case(?1)) > 0 OR instr(fold_case(body), fold_case(?1)) > 0 ORDER BY updated DESC LIMIT ?2',
        [q, limit]);
    return rows.map((r) => r.id as string);
  }

  /** Replaces every row with `entries` (the sealed VaultIndex records) and writes a fresh snapshot. */
  async rebuild(entries: readonly VaultEntry[]): Promise<void> {
    this.assertOpen();
    this.db.exec('DELETE FROM files');
    this.upsert(entries);
    await this.flush();
  }

  private schedulePersist(): void {
    this.dirty = true;
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, PERSIST_DELAY_MS);
  }

  /** Writes the sealed snapshot now if anything changed. Writes are serialised. */
  flush(): Promise<void> {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    this.writing = this.writing.then(async () => {
      if (!this.dirty || this.closed) return;
      this.dirty = false;
      const plain = this.opts.sqlite.capi.sqlite3_js_db_export(this.db);
      try {
        const sealed = await this.opts.keys.sealBytes(plain, SNAPSHOT_PURPOSE);
        await this.opts.store.write(LocalIndex.snapshotName(this.opts.keys), sealed);
      } catch (err) {
        this.dirty = true;
        this.opts.onPersistError?.(err);
      } finally {
        plain.fill(0);
      }
    });
    return this.writing;
  }

  /** Flushes pending changes and frees the database. */
  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    this.db.close();
  }
}
