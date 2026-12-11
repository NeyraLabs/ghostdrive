import { describe, expect, it } from 'vitest';
import { MemoryBlockstore, TieredBlockstore } from '../blockstore.js';

describe('TieredBlockstore tier list', () => {
  it('snapshots the caller\u2019s array, so mutating it later cannot redirect writes', async () => {
    const hot = new MemoryBlockstore();
    const cold = new MemoryBlockstore();
    const other = new MemoryBlockstore();
    const tiers = [hot, cold];
    const store = new TieredBlockstore(tiers);

    tiers[0] = other;
    tiers.length = 1;

    await store.put('cid1', new Uint8Array([9]));
    expect(await hot.has('cid1')).toBe(true);
    expect(await other.has('cid1')).toBe(false);
    expect(await store.get('cid1')).toEqual(new Uint8Array([9]));
  });
});
