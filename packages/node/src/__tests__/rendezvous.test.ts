import { describe, expect, it } from 'vitest';
import { RendezvousServer } from '../rendezvous.js';

describe('RendezvousServer owner replacement', () => {
  it('keeps the old entry when a newer registration from another peer is refused', () => {
    // The budget holds the old entry and the filler (935 of 1000), but not the larger
    // replacement, and neither entry has been idle long enough to evict.
    const server = new RendezvousServer(undefined as never, 600_000, { budgetBytes: 1000 });
    const now = 1_000_000;
    expect(server.register('k', 'peerOld', 'x'.repeat(100), [], now, 'owner1', 100)).toBe(true);
    expect(server.register('other', 'peerFiller', 'y'.repeat(300), [], now)).toBe(true);
    expect(server.register('k', 'peerNew', 'z'.repeat(400), [], now + 1000, 'owner1', 200)).toBe(false);
    expect(server.lookup('k', 'someoneElse', now + 1000).map((e) => e.id)).toEqual(['peerOld']);
  });

  it('still replaces the old entry when the newer registration fits', () => {
    const server = new RendezvousServer(undefined as never, 600_000, { budgetBytes: 100_000 });
    const now = 1_000_000;
    expect(server.register('k', 'peerOld', 'x'.repeat(10), [], now, 'owner1', 100)).toBe(true);
    expect(server.register('k', 'peerNew', 'y'.repeat(10), [], now + 1, 'owner1', 200)).toBe(true);
    expect(server.lookup('k', 'someoneElse', now + 1).map((e) => e.id)).toEqual(['peerNew']);
  });
});
