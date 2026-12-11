import { describe, expect, it, vi } from 'vitest';
import { DocSync } from './docSync.js';

async function startWith(discoverEveryMs: number, presenceEveryMs: number): Promise<void> {
  const node = {
    peerId: { toString: () => 'self' },
    handle: async () => undefined,
    unhandle: async () => undefined,
    getPeers: () => [],
    getMultiaddrs: () => [],
    getConnections: () => [],
    contentRouting: {
      provide: async () => undefined,
      findProviders: async function* () { /* nobody */ },
    },
    peerStore: { merge: async () => undefined },
  };
  const keys = {
    keyId: 'ring-1',
    rendezvous: async () => new Uint8Array(32).fill(3),
    sealSync: async () => new Uint8Array([9]),
    openSync: async () => { throw new Error('not this ring'); },
  };
  const sync = new DocSync(node as never, {
    keys: keys as never,
    localHeads: async () => [],
    onRemote: async () => undefined,
    discoverEveryMs,
    presenceEveryMs,
  });
  await sync.start();
  await sync.stop();
}

describe('DocSync intervals', () => {
  it('an unusable discovery interval falls back to a minute instead of walking the DHT every millisecond', async () => {
    const delays: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((_fn: unknown, ms?: number) => {
      delays.push(ms);
      return setTimeout(() => undefined, 0);
    }) as never);
    try {
      for (const every of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) await startWith(every, 0);
      expect(delays).toEqual([60_000, 60_000, 60_000, 60_000]);
    } finally { spy.mockRestore(); }
  });

  it('keeps usable intervals, presence 0 stays off, and delays past the timer limit are clamped', async () => {
    const delays: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((_fn: unknown, ms?: number) => {
      delays.push(ms);
      return setTimeout(() => undefined, 0);
    }) as never);
    try {
      await startWith(1234, 0);
      await startWith(3_000_000_000, Number.POSITIVE_INFINITY);
      expect(delays).toEqual([1234, 2_147_483_647, 2_147_483_647]);
    } finally { spy.mockRestore(); }
  });
});
