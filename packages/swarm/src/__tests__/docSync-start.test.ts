import { describe, expect, it, vi } from 'vitest';
import { DocSync } from '../docSync.js';

describe('doc sync start', () => {
  it('can be retried when registering the handler fails, instead of reporting itself running', async () => {
    let handleCalls = 0;
    let lookups = 0;
    const self = { toString: () => 'self', equals: (other: { toString(): string }) => other.toString() === 'self' };
    const node = {
      peerId: self,
      getPeers: () => [],
      getMultiaddrs: () => [],
      handle: async () => {
        handleCalls += 1;
        if (handleCalls === 1) throw new Error('already handled');
      },
      unhandle: async () => undefined,
      peerStore: { merge: async () => undefined },
      contentRouting: {
        provide: async () => undefined,
        findProviders: async function* (): AsyncGenerator<never> { lookups += 1; },
      },
    };
    const ring = {
      keys: {
        keyId: 'k1',
        rendezvous: async () => new Uint8Array(32),
        sealSync: async () => new Uint8Array(),
        openSync: async () => { throw new Error('not this ring'); },
      },
      localHeads: async () => [],
      onRemote: async () => undefined,
    };
    const sync = new DocSync(node as never, { ...ring, presenceEveryMs: 0, discoverEveryMs: 60_000 } as never);
    try {
      await expect(sync.start()).rejects.toThrow('already handled');
      // The retry registers the handler and starts discovery; before, `running` stayed true from the failed
      // attempt, so this returned at once and the device never synced or announced itself.
      await sync.start();
      expect(handleCalls).toBe(2);
      await vi.waitFor(() => { expect(lookups).toBe(2); }); // today's and yesterday's rendezvous keys
    } finally {
      await sync.stop();
    }
  });
});
