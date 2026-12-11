import { describe, expect, it } from 'vitest';
import { NetworkBlockstore, type BlockSource } from './networkBlockstore.js';
import { MemStore } from './__tests__/simSwarm.js';

class FakePeer {
  constructor(readonly id: string) {}
  toString(): string { return this.id; }
  equals(o: unknown): boolean { return o instanceof FakePeer && o.id === this.id; }
}

describe('a hedge request that throws', () => {
  it('frees its hedge slot and re-hedges to another holder instead of waiting on the slow source', async () => {
    const peers = [new FakePeer('peer-b'), new FakePeer('peer-c'), new FakePeer('peer-d')];
    let connected = peers.slice(0, 1);
    let phase: 'seed' | 'target' = 'seed';
    let targetCalls = 0;
    let releasePrimary: () => void = () => undefined;
    const block = new TextEncoder().encode('target-block');
    const exchange: BlockSource = {
      async fetchManyFrom(_peer, cids, _budget, options) {
        if (phase === 'seed') {
          const out = new Map<string, Uint8Array>();
          for (const cid of cids) { const b = new TextEncoder().encode(cid); out.set(cid, b); options?.onBlock?.(cid, b); }
          return out;
        }
        targetCalls += 1;
        if (targetCalls === 1) return new Promise<Map<string, Uint8Array>>((resolve) => { releasePrimary = () => resolve(new Map()); });
        if (targetCalls === 2) throw new Error('hedge source exploded');
        options?.onBlock?.('target', block);
        return new Map([['target', block]]);
      },
      takeTransportFailure: () => false,
      takeRejected: () => 0,
    };
    const node = {
      peerId: new FakePeer('self'),
      getPeers: () => connected,
      contentRouting: {
        provide: async () => undefined,
        // eslint-disable-next-line require-yield
        findProviders: async function* () { /* no DHT here */ },
      },
      peerStore: { merge: async () => undefined },
    } as unknown as ConstructorParameters<typeof NetworkBlockstore>[0];
    const net = new NetworkBlockstore(node, new MemStore(), exchange, { provide: false, timeoutMs: 15_000 });
    // Each peer serves one block alone first, so all three count as recent holders (hedges only go to those).
    for (const peer of peers) {
      connected = [peer];
      await expect(net.get(`seed-${peer.id}`)).resolves.toBeDefined();
    }
    connected = peers;
    phase = 'target';
    // The first ask hangs, the hedge (after the 400 ms floor) throws: the block must be re-hedged
    // to the third holder and arrive without the hung source ever answering.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([
      net.get('target'),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 5_000); }),
    ]);
    clearTimeout(timer);
    releasePrimary();
    expect(got).toEqual(block);
    expect(targetCalls).toBe(3);
    expect(net.multipath.hedged).toBe(2);
    expect(net.multipath.hedgeWins).toBe(1);
  });
});
