import { describe, expect, it } from 'vitest';
import { RendezvousServer } from '../rendezvous.js';

describe('RendezvousServer per-peer key cap', () => {
  it('expired entries do not hold the peer\'s key slots until the next sweep', () => {
    const server = new RendezvousServer(undefined as never, 1_000);
    const now = 1_000_000;
    for (let i = 0; i < 8; i++) expect(server.register(`k${i}`, 'peer1', 'x', [], now)).toBe(true);
    // a ninth live key is still refused
    expect(server.register('k8', 'peer1', 'x', [], now + 10)).toBe(false);
    // once those entries have expired (and before any sweep runs), a new key is accepted
    expect(server.register('k8', 'peer1', 'x', [], now + 2_000)).toBe(true);
    expect(server.lookup('k8', 'someoneElse', now + 2_000).map((e) => e.id)).toEqual(['peer1']);
  });
});
