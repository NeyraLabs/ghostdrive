import { describe, expect, it, vi } from 'vitest';
import { DocSync } from '../docSync.js';

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20); });

describe('doc sync discovery', () => {
  it('does not pile discovery rounds on top of a round still walking the DHT', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const self = { toString: () => 'self', equals: (other: { toString(): string }) => other.toString() === 'self' };
    const node = {
      peerId: self,
      getPeers: () => [],
      getMultiaddrs: () => [],
      handle: async () => undefined,
      unhandle: async () => undefined,
      peerStore: { merge: async () => undefined },
      contentRouting: {
        provide: async () => undefined,
        findProviders: async function* (): AsyncGenerator<never> {
          calls += 1;
          active += 1;
          maxActive = Math.max(maxActive, active);
          try { await gate; } finally { active -= 1; }
        },
      },
    };
    const ring = (keyId: string) => ({
      keys: {
        keyId,
        rendezvous: async () => new Uint8Array(32),
        sealSync: async () => new Uint8Array(),
        openSync: async () => { throw new Error('not this ring'); },
      },
      localHeads: async () => [],
      onRemote: async () => undefined,
    });
    const sync = new DocSync(node as never, { ...ring('k1'), presenceEveryMs: 0, discoverEveryMs: 60_000 } as never);
    try {
      await sync.start(); // the first round starts at once and blocks in the DHT walk
      await tick();
      expect(calls).toBe(1);
      // The interval firing again (and a ring being added) while that round runs must not start a second walk:
      // a round exchanges with each provider in turn, so it routinely outlasts the interval.
      const again = sync.discover();
      sync.addRing(ring('k2') as never);
      await tick();
      expect(calls).toBe(1);
      expect(maxActive).toBe(1);
      release();
      await again;
      // The queued ring is discovered once the first round finishes: two day-keys per ring, four walks in all.
      await vi.waitFor(() => { expect(calls).toBe(4); });
      expect(maxActive).toBe(1);
    } finally {
      release();
      await sync.stop();
    }
  });
});
