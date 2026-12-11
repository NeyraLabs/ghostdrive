import { describe, expect, it } from 'vitest';
import { NetworkBlockstore, type BlockSource } from './networkBlockstore.js';
import { MemStore } from './__tests__/simSwarm.js';

class FakePeer {
  constructor(readonly id: string) {}
  toString(): string { return this.id; }
  equals(o: unknown): boolean { return o instanceof FakePeer && o.id === this.id; }
}

describe('expired bans', () => {
  it('are pruned instead of accumulating one entry per lying peer id for the life of the store', async () => {
    const liar = new FakePeer('peer-liar');
    let rejected = 1;
    const exchange: BlockSource = {
      fetchManyFrom: async () => new Map<string, Uint8Array>(),
      takeTransportFailure: () => false,
      takeRejected: () => { const n = rejected; rejected = 0; return n; },
    };
    const node = {
      peerId: new FakePeer('self'),
      getPeers: () => [liar],
      contentRouting: {
        provide: async () => undefined,
        // eslint-disable-next-line require-yield
        findProviders: async function* () { /* no DHT here */ },
      },
      peerStore: { merge: async () => undefined },
    } as unknown as ConstructorParameters<typeof NetworkBlockstore>[0];
    const net = new NetworkBlockstore(node, new MemStore(), exchange, { provide: false, timeoutMs: 15_000 });
    const banned = (net as unknown as { banned: Map<string, number> }).banned;
    const longAgo = Date.now() - 11 * 60_000; // past the ten-minute ban
    for (let i = 0; i < 1025; i++) banned.set(`liar-${i}`, longAgo);
    const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
    await expect(net.get(cid)).resolves.toBeUndefined();
    // The fresh ban stays; the 1025 expired ones, whose peers may never reconnect to be
    // re-checked, are gone.
    expect([...banned.keys()]).toEqual(['peer-liar']);
    expect(net.sources().find((s) => s.peer === 'peer-liar')?.banned).toBe(true);
  });
});
