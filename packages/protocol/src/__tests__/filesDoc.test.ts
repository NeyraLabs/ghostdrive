import { describe, expect, it } from 'vitest';
import * as A from '@automerge/automerge';
import { readFilesDoc, removeFileRecord, upsertFileRecord, type FilesDoc } from '../filesDoc.js';
import type { VaultEntry } from '../vault.js';

const e = (i: number, extra: Partial<VaultEntry> = {}): VaultEntry => ({
  cid: `bafk${i}`, capString: `drive369:v3:bafk${i}:k`, name: `f${i}`, mime: 'text/plain', size: i, chunks: 1, created: i, ...extra,
});

describe('files document', () => {
  it('upserts, pins, removes with tombstones and revives', () => {
    let d = A.init<FilesDoc>();
    d = A.change(d, (x) => { upsertFileRecord(x, e(1)); upsertFileRecord(x, e(2)); });
    d = A.change(d, (x) => { upsertFileRecord(x, e(1, { pinned: ['pinata'] })); removeFileRecord(x, 'bafk2'); });
    let v = readFilesDoc(d);
    expect(v.live).toEqual([e(1, { pinned: ['pinata'] })]);
    expect(v.removed).toEqual(['bafk2']);
    const heads = A.getHeads(d);
    d = A.change(d, (x) => { upsertFileRecord(x, e(1, { pinned: ['pinata'] })); }); // no-op
    expect(A.getHeads(d)).toEqual(heads);
    d = A.change(d, (x) => { upsertFileRecord(x, e(2)); });
    v = readFilesDoc(d);
    expect(v.live.map((f) => f.cid).sort()).toEqual(['bafk1', 'bafk2']);
  });

  it('skips malformed live records instead of inventing undefined and NaN fields', () => {
    const good = { cap: 'c', name: 'f', mime: 'text/plain', size: 1, chunks: 1, created: 1, updated: 1 };
    const d = {
      good,
      bare: { cap: 'c' },
      nan: { ...good, size: Number.NaN },
      negative: { ...good, chunks: -1 },
      pinned: { ...good, pinned: [42] },
      gone: { removed: true },
    } as unknown as FilesDoc;
    const v = readFilesDoc(d);
    expect(v.live.map((f) => f.cid)).toEqual(['good']);
    expect(v.removed).toEqual(['gone']);
  });

  it('a removal on one device wins over a stale copy on another', () => {
    const base = A.change(A.init<FilesDoc>(), (x) => { upsertFileRecord(x, e(1)); });
    const phone = A.change(A.clone(base), (x) => { removeFileRecord(x, 'bafk1'); });
    const merged = A.merge(A.clone(base), phone);
    expect(readFilesDoc(merged).removed).toEqual(['bafk1']);
  });
});
