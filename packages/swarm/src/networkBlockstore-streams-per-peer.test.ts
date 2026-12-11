import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

function store(streamsPerPeer: number): NetworkBlockstore {
  const peer = { toString: () => 'peer-1', equals: () => false };
  const node = {
    peerId: { toString: () => 'self' },
    getPeers: () => [peer],
    contentRouting: { provide: async () => undefined, findProviders: async function* () { /* none */ } },
    peerStore: { merge: async () => undefined },
  };
  const local = {
    get: async () => undefined,
    put: async () => undefined,
    has: async () => false,
    delete: async () => undefined,
    keys: async function* () { /* none */ },
  };
  const exchange = {
    fetchManyFrom: async (_peer: unknown, cids: readonly string[]) =>
      new Map(cids.map((c) => [c, new TextEncoder().encode(c)])),
    takeTransportFailure: () => false,
    takeRejected: () => 0,
  };
  return new NetworkBlockstore(node as never, local as never, exchange as never, {
    provide: false, timeoutMs: 5_000, streamsPerPeer,
  });
}

describe('NetworkBlockstore streamsPerPeer', () => {
  it('an unusable cap falls back to the default instead of hanging get() forever', async () => {
    for (const cap of [0, -1, Number.NaN]) {
      const got = await Promise.race([
        store(cap).get('blk-1'),
        new Promise<undefined>((r) => setTimeout(() => r(undefined), 1_000)),
      ]);
      expect(got, String(cap)).toBeDefined();
      expect(new TextDecoder().decode(got)).toBe('blk-1');
    }
  });

  it('keeps an explicit usable cap', async () => {
    const got = await store(1).get('blk-2');
    expect(new TextDecoder().decode(got)).toBe('blk-2');
  });
});
