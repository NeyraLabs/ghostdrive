import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

const peer = (id: string) => ({ toString: () => id, equals: (o: { toString(): string }) => o.toString() === id });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

describe('hedging without a fresh holder', () => {
  it('still hedges to a holder that only becomes fresh after the hedge timer fired', async () => {
    let peers = [peer('slow')];
    const asked = new Map<string, string[]>();
    const exchange = {
      fetchManyFrom: async (p: { toString(): string }, cids: readonly string[], _budget: number,
        options: { onBlock?: (cid: string, block: Uint8Array) => void } = {}) => {
        asked.set(p.toString(), [...(asked.get(p.toString()) ?? []), ...cids]);
        if (p.toString() === 'slow') await sleep(4_000);
        const out = new Map(cids.map((cid) => [cid, new TextEncoder().encode(cid)]));
        for (const [cid, block] of out) options.onBlock?.(cid, block);
        return out;
      },
      takeTransportFailure: () => false,
      takeRejected: () => 0,
    };
    const blocks = new Map<string, Uint8Array>();
    const local = {
      put: async (cid: string, bytes: Uint8Array) => { blocks.set(cid, bytes); },
      get: async (cid: string) => blocks.get(cid),
      has: async (cid: string) => blocks.has(cid),
      delete: async (cid: string) => { blocks.delete(cid); },
      keys: async function* () { yield* blocks.keys(); },
    };
    const node = {
      peerId: peer('self'),
      getPeers: () => peers,
      contentRouting: { provide: async () => undefined, findProviders: async function* () { /* no DHT */ } },
      peerStore: { merge: async () => undefined },
    };
    const net = new NetworkBlockstore(node as never, local as never, exchange as never, { provide: false, timeoutMs: 10_000 });

    const wanted = net.get('blk-a');
    // The hedge timer fires while only the slow source is connected: nobody fresh to hedge to yet.
    await sleep(1_800);
    peers = [peer('slow'), peer('late')];
    // Serving another block makes `late` a fresh holder; the slow block should now be hedged to it.
    await net.get('blk-c');
    await sleep(80);
    expect(asked.get('late')).toContain('blk-a');
    await expect(wanted).resolves.toBeDefined();
  });
});
