import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { cidOf } from '../cid.js';
import { selfAudit } from '../proof.js';

describe('selfAudit', () => {
  it('a negative sample size audits nothing, not almost everything', async () => {
    const store = new MemoryBlockstore();
    for (const text of ['a', 'b', 'c']) {
      const bytes = new TextEncoder().encode(text);
      await store.put(await cidOf(bytes), bytes);
    }
    expect(await selfAudit(store, -1)).toEqual({ sampled: 0, passed: 0, failed: [] });
    expect((await selfAudit(store, 2)).sampled).toBe(2);
  });
});
