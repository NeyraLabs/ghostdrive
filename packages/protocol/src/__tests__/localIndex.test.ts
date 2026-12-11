import { beforeAll, describe, expect, it } from 'vitest';
import sqliteInit, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { KeyRing } from '../crypto.js';
import { LocalIndex, MemorySnapshotStore, OpfsSnapshotStore } from '../localIndex.js';
import type { VaultEntry } from '../vault.js';
import { MemDir } from './opfsShim.js';

let sqlite: Sqlite3Static;
beforeAll(async () => { sqlite = await sqliteInit(); });

const ring = (seed: number) => KeyRing.fromRootMaterial(new Uint8Array(32).fill(seed));
const entry = (i: number, name = `file-${i}.txt`): VaultEntry => ({
  cid: `bafkrei${String(i).padStart(10, '0')}`, capString: `drive369:v3:cid${i}:secretkey${i}`, name,
  mime: 'text/plain', size: i * 10, chunks: 1, created: 1_000 + i,
});

describe('LocalIndex', () => {
  it('lists newest first, pages, searches, updates and removes', async () => {
    const idx = await LocalIndex.open({ keys: await ring(1), store: new MemorySnapshotStore(), sqlite });
    expect(idx.restored).toBe(false);
    idx.upsert([entry(1, 'Quarterly Report.pdf'), entry(2, 'holiday.jpg'), entry(3, 'report-draft.docx'), entry(4, 'a_b.txt')]);
    expect(idx.list().map((e) => e.name)).toEqual(['a_b.txt', 'report-draft.docx', 'holiday.jpg', 'Quarterly Report.pdf']);
    expect(idx.list({ limit: 2, offset: 1 }).map((e) => e.name)).toEqual(['report-draft.docx', 'holiday.jpg']);
    expect(idx.list({ query: 'REPORT' }).map((e) => e.name)).toEqual(['report-draft.docx', 'Quarterly Report.pdf']);
    expect(idx.count('report')).toBe(2);
    expect(idx.list({ query: '_' }).map((e) => e.name)).toEqual(['a_b.txt']); // '_' is a literal, not a wildcard
    expect(idx.list({ query: 'zz"' })).toEqual([]); // quotes cannot break the FTS query
    idx.upsert([{ ...entry(2, 'holiday.jpg'), pinned: ['pinata'] }]);
    expect(idx.get(entry(2).cid)?.pinned).toEqual(['pinata']);
    expect(idx.count()).toBe(4);
    idx.remove(entry(2).cid);
    expect(idx.count()).toBe(4 - 1);
    expect(idx.list({ query: 'holiday' })).toEqual([]);
    await idx.close();
  });

  it('round-trips through a sealed snapshot that holds no clear text', async () => {
    const keys = await ring(2);
    const root = new MemDir();
    const store = new OpfsSnapshotStore(root);
    const a = await LocalIndex.open({ keys, store, sqlite });
    a.upsert([entry(1, 'secret-plans.txt'), entry(2)]);
    await a.close();

    const b = await LocalIndex.open({ keys, store, sqlite });
    expect(b.restored).toBe(true);
    expect(b.list({ query: 'secret' })[0]).toEqual(entry(1, 'secret-plans.txt'));
    await b.close();

    const text = new TextDecoder('latin1');
    for (const bytes of root.allBytes()) {
      const s = text.decode(bytes);
      expect(s).not.toContain('secret');
      expect(s).not.toContain('SQLite format');
    }
  });

  it('starts empty (restored = false) under another key ring or with a damaged snapshot', async () => {
    const store = new MemorySnapshotStore();
    const keys = await ring(3);
    const a = await LocalIndex.open({ keys, store, sqlite });
    a.upsert([entry(1)]);
    await a.close();

    const other = await ring(4);
    const name = LocalIndex.snapshotName(keys);
    await store.write(LocalIndex.snapshotName(other), (await store.read(name)) as Uint8Array);
    const wrongKey = await LocalIndex.open({ keys: other, store, sqlite });
    expect(wrongKey.restored).toBe(false);
    expect(wrongKey.count()).toBe(0);

    const sealed = (await store.read(name)) as Uint8Array;
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] as number) ^ 1;
    await store.write(name, sealed);
    const damaged = await LocalIndex.open({ keys, store, sqlite });
    expect(damaged.restored).toBe(false);
  });

  it('indexes notes for search and keeps them sealed at rest', async () => {
    const keys = await ring(6);
    const store = new MemorySnapshotStore();
    const idx = await LocalIndex.open({ keys, store, sqlite });
    idx.replaceNotes([
      { id: 'a', title: 'Shopping', body: 'milk and eggs', updated: 1 },
      { id: 'b', title: 'Ideas', body: 'a film about eggs', updated: 2 },
      { id: 'c', title: 'Todo', body: 'call mom', updated: 3 },
    ]);
    expect(idx.searchNotes('EGGS')).toEqual(['b', 'a']);
    expect(idx.searchNotes('to')).toEqual(['c']);
    idx.replaceNotes([{ id: 'c', title: 'Todo', body: 'call mom', updated: 3 }]);
    expect(idx.searchNotes('eggs')).toEqual([]);
    // a change to one note and a note gone: only those rows move, search stays right
    idx.replaceNotes([{ id: 'a', title: 'Shopping', body: 'milk and eggs', updated: 1 }, { id: 'c', title: 'Todo', body: 'call mom', updated: 3 }]);
    idx.syncNotes([{ id: 'a', title: 'Shopping', body: 'milk and bread', updated: 4 }, { id: 'd', title: 'New', body: 'fresh eggs', updated: 5 }], []);
    expect(idx.searchNotes('eggs')).toEqual(['d']);
    expect(idx.searchNotes('bread')).toEqual(['a']);
    idx.syncNotes([], ['d', 'a']);
    expect(idx.searchNotes('eggs')).toEqual([]);
    expect(idx.searchNotes('mom')).toEqual(['c']);
    await idx.close();
    const again = await LocalIndex.open({ keys, store, sqlite });
    expect(again.searchNotes('mom')).toEqual(['c']);
    for (const bytes of store.files.values()) expect(new TextDecoder('latin1').decode(bytes)).not.toContain('call mom');
  });

  it('matches a short non-ASCII query case-insensitively', async () => {
    const idx = await LocalIndex.open({ keys: await ring(7), store: new MemorySnapshotStore(), sqlite });
    idx.upsert([entry(1, 'Äpfel.txt'), entry(2, 'plain.txt')]);
    // Below 3 characters the search is a substring scan, and SQLite LIKE folds ASCII only,
    // so 'äp' used to miss 'Äpfel.txt' even though the query is documented case-insensitive.
    expect(idx.list({ query: 'äp' }).map((e) => e.name)).toEqual(['Äpfel.txt']);
    expect(idx.count('äp')).toBe(1);
    idx.replaceNotes([{ id: 'n', title: 'Obst', body: 'Äpfel kaufen', updated: 1 }]);
    expect(idx.searchNotes('äp')).toEqual(['n']);
    await idx.close();
  });

  it('rebuild replaces every row and persists', async () => {
    const keys = await ring(5);
    const store = new MemorySnapshotStore();
    const idx = await LocalIndex.open({ keys, store, sqlite });
    idx.upsert([entry(1), entry(2)]);
    await idx.rebuild([entry(3)]);
    expect(idx.list().map((e) => e.cid)).toEqual([entry(3).cid]);
    const again = await LocalIndex.open({ keys, store, sqlite });
    expect(again.count()).toBe(1);
  });
});
