import { describe, expect, it } from 'vitest';
import { MAX_REPLY_CHARS, RendezvousServer } from '../rendezvous.js';

describe('RendezvousServer.lookup reply size', () => {
  it('counts JSON escaping, so quote-heavy entries cannot overflow the reply frame', () => {
    const server = new RendezvousServer(undefined as never, 600_000);
    const now = 1_000_000;
    // Each blob is 15 000 quotes: 15 000 raw characters, 30 000 once JSON-escaped.
    // Counting raw characters admitted all three (about 45 000 of the 64 512 budget)
    // and wrote a roughly 90 000-character reply past the 64 KiB frame cap.
    for (const peer of ['peerA', 'peerB', 'peerC']) {
      expect(server.register('keykeykey1', peer, '"'.repeat(15_000), [], now)).toBe(true);
    }
    const out = server.lookup('keykeykey1', 'someoneElse', now);
    expect(out).toHaveLength(2);
    expect(JSON.stringify({ v: 1, peers: out }).length).toBeLessThanOrEqual(MAX_REPLY_CHARS + 1024);
  });

  it('still returns ordinary entries whole', () => {
    const server = new RendezvousServer(undefined as never, 600_000);
    const now = 1_000_000;
    expect(server.register('keykeykey1', 'peerA', 'aGVsbG8', ['/ip4/1.2.3.4/tcp/4369'], now)).toBe(true);
    expect(server.lookup('keykeykey1', 'someoneElse', now)).toEqual([
      { id: 'peerA', addrs: ['/ip4/1.2.3.4/tcp/4369'], blob: 'aGVsbG8' },
    ]);
  });
});
