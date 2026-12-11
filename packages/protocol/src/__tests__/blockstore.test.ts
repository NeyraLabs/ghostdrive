import { describe, expect, it } from 'vitest';
import { IDBTable } from '../blockstore.js';

interface FakeRange { lower: string; upper?: string; lowerOpen: boolean; upperOpen: boolean }

/** A request that answers as soon as its handler is set, the way requestToPromise expects. */
class FakeRequest {
  onerror: unknown = null;
  constructor(readonly result: number) {}
  set onsuccess(fn: () => void) { fn(); }
}

/** An IDBTable over a fake database whose count() honours the key range it is given, in string order. */
function tableOver(keys: readonly string[]): IDBTable<unknown> {
  const db = {
    transaction: () => ({
      objectStore: () => ({
        count: (range: FakeRange) => new FakeRequest(keys.filter((k) =>
          (range.lowerOpen ? k > range.lower : k >= range.lower)
          && (range.upper === undefined || (range.upperOpen ? k < range.upper : k <= range.upper))).length),
      }),
    }),
  };
  return new IDBTable<unknown>(Promise.resolve(db) as unknown as Promise<IDBDatabase>, 'index');
}

describe('IDBTable.countPrefix', () => {
  it('counts every key with the prefix, even one that continues past a \\uffff unit', async () => {
    const g = globalThis as { IDBKeyRange?: unknown };
    const before = g.IDBKeyRange;
    g.IDBKeyRange = {
      bound: (lower: string, upper: string, lowerOpen = false, upperOpen = false): FakeRange => ({ lower, upper, lowerOpen, upperOpen }),
      lowerBound: (lower: string, lowerOpen = false): FakeRange => ({ lower, lowerOpen, upperOpen: true }),
    };
    try {
      const table = tableOver(['key1:abc', 'key1:\uffff', 'key1:\uffffx', 'key2:abc', 'key0:zzz']);
      expect(await table.countPrefix('key1:')).toBe(3);
      const trailing = tableOver(['a\uffffx', 'a\uffff\uffffy', 'a', 'b']);
      expect(await trailing.countPrefix('a\uffff')).toBe(2);
    } finally {
      g.IDBKeyRange = before;
    }
  });
});
