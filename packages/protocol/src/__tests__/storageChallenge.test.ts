import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { cidOf } from '../cid.js';
import { answerChallenge, createChallenge, verifyProof } from '../proof.js';

describe('storage challenge proof digest', () => {
  it('only the canonical lowercase hex spelling verifies', async () => {
    const store = new MemoryBlockstore();
    const block = new TextEncoder().encode('a held block');
    const cid = await cidOf(block);
    await store.put(cid, block);
    const challenge = createChallenge(cid, block.length);
    const proof = await answerChallenge(store, challenge);
    expect(proof).toBeDefined();
    expect(await verifyProof(store, challenge, proof!)).toBe(true);
    expect(await verifyProof(store, challenge, { ...proof!, digest: `${proof!.digest}f` })).toBe(false);
    expect(await verifyProof(store, challenge, { ...proof!, digest: proof!.digest.toUpperCase() })).toBe(false);
    expect(await verifyProof(store, challenge, { ...proof!, digest: `zz${proof!.digest.slice(2)}` })).toBe(false);
  });
});
