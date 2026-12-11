import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

function store(timeoutMs: number): NetworkBlockstore {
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
    // The real BlockExchange builds AbortSignal.timeout(timeoutMs), which throws for NaN/Infinity.
    fetchManyFrom: async (_peer: unknown, cids: readonly string[], budget: number) => {
      AbortSignal.timeout(budget);
      return new Map(cids.map((c) => [c, new TextEncoder().encode(c)]));
    },
    takeTransportFailure: () => false,
    takeRejected: () => 0,
  };
  return new NetworkBlockstore(node as never, local as never, exchange as never, {
    provide: false, timeoutMs,
  });
}

describe('NetworkBlockstore timeoutMs', () => {
  it('an unusable budget falls back or clamps instead of settling every miss without asking', async () => {
    for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e15]) {
      const got = await store(timeoutMs).get('blk-1');
      expect(got, String(timeoutMs)).toBeDefined();
      expect(new TextDecoder().decode(got)).toBe('blk-1');
    }
  });

  it('keeps an explicit usable budget', async () => {
    const got = await store(5_000).get('blk-2');
    expect(new TextDecoder().decode(got)).toBe('blk-2');
  });
});
