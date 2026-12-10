import { describe, expect, it } from 'vitest';
import { MemoryBlockstore } from '../blockstore.js';
import { cidOf, fromHex, sha256, toHex } from '../cid.js';
import { answerChallenge, createChallenge, verifyProof, type StorageChallenge } from '../proof.js';

describe('storage proofs', () => {
  it('refuses a proof over an empty sample, which anyone can forge from the nonce alone', async () => {
    const block = new TextEncoder().encode('hello block');
    const cid = await cidOf(block);
    const store = new MemoryBlockstore();
    await store.put(cid, block);
    const nonce = '00'.repeat(16);
    // sha256(empty sample ‖ nonce): computable without holding the block.
    const forged = { cid, nonce, digest: toHex(await sha256(fromHex(nonce))) };
    const empty: StorageChallenge[] = [
      { cid, nonce, offset: block.length, length: 4096, issuedAt: 0 },
      { cid, nonce, offset: 999, length: 4096, issuedAt: 0 },
      { cid, nonce, offset: 0, length: 0, issuedAt: 0 },
      { cid, nonce, offset: Number.NaN, length: 4, issuedAt: 0 },
    ];
    for (const challenge of empty) {
      expect(await verifyProof(store, challenge, forged)).toBe(false);
      expect(await answerChallenge(store, challenge)).toBeUndefined();
    }
    // A non-hex nonce was silently read as zero bytes, so the same forgery verified under it too.
    const badNonce = 'zz'.repeat(16);
    const challenge = { cid, nonce: badNonce, offset: 999, length: 1, issuedAt: 0 };
    expect(await verifyProof(store, challenge, { ...forged, nonce: badNonce })).toBe(false);
  });

  it('verifies a real proof and refuses respelled digests', async () => {
    const block = new TextEncoder().encode('hello block');
    const cid = await cidOf(block);
    const store = new MemoryBlockstore();
    await store.put(cid, block);
    const challenge = createChallenge(cid, block.length);
    const proof = await answerChallenge(store, challenge);
    expect(proof).toBeDefined();
    expect(await verifyProof(store, challenge, proof!)).toBe(true);
    expect(await verifyProof(store, challenge, { ...proof!, digest: proof!.digest.toUpperCase() })).toBe(false);
    expect(await verifyProof(store, challenge, { ...proof!, digest: `${proof!.digest}a` })).toBe(false);
  });

  it('never mints a challenge with an empty sample', async () => {
    const cid = await cidOf(new TextEncoder().encode('hello block'));
    expect(() => createChallenge(cid, 0)).toThrow(RangeError);
    expect(() => createChallenge(cid, 10, 0)).toThrow(RangeError);
    const challenge = createChallenge(cid, 10);
    expect(challenge.length).toBeGreaterThanOrEqual(1);
    expect(challenge.offset + challenge.length).toBeLessThanOrEqual(10);
  });
});
