import { describe, expect, it } from 'vitest';
import { peerIdOfSeed } from '../peer.js';

describe('a peer made from a seed (a link made in advance keeps its host address until the day)', () => {
  it('has the same peer id every time, so a link made today reaches the host next week', async () => {
    const seed = new Uint8Array(32).fill(7);
    expect(await peerIdOfSeed(seed)).toBe(await peerIdOfSeed(seed.slice()));
    expect(await peerIdOfSeed(seed)).toMatch(/^12D3Koo/);
  });
  it('differs from seed to seed, so two peers are not linkable to each other or to the device', async () => {
    expect(await peerIdOfSeed(new Uint8Array(32).fill(1))).not.toBe(await peerIdOfSeed(new Uint8Array(32).fill(2)));
  });
});
