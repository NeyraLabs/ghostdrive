import { describe, expect, it, vi } from 'vitest';
import { keepAlive } from './hardening.js';

const PEER = '12D3KooW9pNAk8aiBuGVQtWRdbkLmo5qVL3e2h5UxbN2Nz9ttwiw';
const GOOD = `/ip4/203.0.113.9/tcp/443/wss/p2p/${PEER}`;

describe('keep-alive tags for bootstrap peers', () => {
  it('skips a malformed address instead of losing keep-alive for the peers after it', async () => {
    const merge = vi.fn(async () => undefined);
    const node = { peerStore: { merge } } as never as Parameters<typeof keepAlive>[0];
    const tagged = await keepAlive(node, [
      'not a multiaddr',
      '/ip4/203.0.113.9/tcp/443/wss/p2p/not-a-peer-id',
      '/ip4/203.0.113.9/tcp/443/wss',
      GOOD,
    ]);
    expect(tagged).toBe(1);
    expect(merge).toHaveBeenCalledTimes(1);
    const [peer, patch] = merge.mock.calls[0] as unknown as [{ toString(): string }, { multiaddrs: { toString(): string }[]; tags: Record<string, { value: number }> }];
    expect(peer.toString()).toBe(PEER);
    expect(patch.multiaddrs.map((m) => m.toString())).toEqual([GOOD]);
    expect(Object.values(patch.tags)).toEqual([{ value: 1 }]);
  });
});
