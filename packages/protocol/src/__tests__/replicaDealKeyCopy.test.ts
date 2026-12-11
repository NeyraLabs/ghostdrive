import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { cidOf } from '../cid.js';
import { ReplicaBlockstore, whitenShard } from '../replicas.js';

describe('ReplicaBlockstore deal key', () => {
  it('copies the deal key, so zeroing the caller buffer afterwards cannot break reads', async () => {
    const block = Uint8Array.from({ length: 64 }, (_, i) => i * 3 + 1);
    const cid = await cidOf(block);
    const dealKey = new Uint8Array(32).fill(9);
    const whitened = await whitenShard([block], dealKey);

    const net = new MemoryBlockstore(); // holds the whitened copy only, not the plain block
    await net.put(whitened.cids[0]!, whitened.blocks[0]!);
    const reader = new ReplicaBlockstore(net, [{
      plain: [cid],
      record: { v: 1, nonce: 'ab'.repeat(16), cids: whitened.cids },
      dealKey,
    }]);

    dealKey.fill(0); // the caller wipes its key material once the source is handed over

    expect(await reader.get(cid)).toEqual(block);
  });
});
