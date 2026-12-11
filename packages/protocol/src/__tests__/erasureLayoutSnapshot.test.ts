import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { ErasureBlockstore, planErasure } from '../erasure.js';

describe('ErasureBlockstore.addLayout', () => {
  it('snapshots the layout, so mutating it afterwards cannot break a later repair', async () => {
    const blocks = [Uint8Array.of(1, 2, 3, 4), Uint8Array.of(5, 6, 7, 8)];
    const plan = await planErasure(blocks, 2, 1);
    const planned = plan.layout.stripes[0]!;

    // The caller keeps (and later mutates) the very arrays it handed over.
    const stripe = { data: [...planned.data], sizes: [...planned.sizes], parity: [...planned.parity] };
    const inner = new MemoryBlockstore();
    await inner.put(stripe.data[1]!, blocks[1]!);
    await inner.put(stripe.parity[0]!, [...plan.parityBlocks.values()][0]!);
    const store = new ErasureBlockstore(inner, [{ v: 1, k: 2, m: 1, stripes: [stripe] }]);

    stripe.data[1] = 'bogus-data-cid';
    stripe.parity[0] = 'bogus-parity-cid';
    stripe.sizes[0] = 1;

    // The first block is missing locally and is rebuilt from the snapshot, at its real size.
    expect(await store.get(planned.data[0]!)).toEqual(blocks[0]);
  });
});
