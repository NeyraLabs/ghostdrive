import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

// The empty block's CID (docs/PROTOCOL-V3.md): fromDht parses it before asking the DHT.
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

const peer = (id: string) => ({ toString: () => id, equals: (other: { toString(): string }) => other.toString() === id });
const local = {
  get: async () => undefined,
  put: async () => undefined,
  has: async () => false,
  delete: async () => undefined,
  keys: async function* (): AsyncGenerator<string> { /* empty */ },
};

describe('NetworkBlockstore fanout', () => {
  it('a fanout below one falls back instead of skipping connected holders for the DHT', async () => {
    for (const fanout of [0, -1]) {
      const holder = peer('peer-1');
      const node = {
        peerId: peer('self'),
        getPeers: () => [holder],
        contentRouting: { provide: async () => undefined, findProviders: async function* () { /* nobody */ } },
        peerStore: { merge: async () => undefined },
      };
      const exchange = {
        fetchManyFrom: async (_p: unknown, cids: readonly string[]) =>
          new Map(cids.map((c) => [c, new TextEncoder().encode(c)])),
        takeTransportFailure: () => false,
        takeRejected: () => 0,
      };
      const net = new NetworkBlockstore(node as never, local as never, exchange as never, {
        fanout, provide: false, timeoutMs: 5_000,
      });
      const got = await net.get(CID);
      expect(got, String(fanout)).toBeDefined();
      expect(new TextDecoder().decode(got)).toBe(CID);
    }
  });

  it('a NaN fanout is the default cap, not every provider the DHT names', async () => {
    const asked: string[] = [];
    const node = {
      peerId: peer('self'),
      getPeers: () => [],
      contentRouting: {
        provide: async () => undefined,
        findProviders: async function* () {
          for (let i = 0; i < 40; i++) yield { id: peer(`peer-${i}`), multiaddrs: [] };
        },
      },
      peerStore: { merge: async () => undefined },
    };
    const exchange = {
      fetchManyFrom: async (p: { toString(): string }) => { asked.push(p.toString()); return new Map(); },
      takeTransportFailure: () => false,
    };
    const net = new NetworkBlockstore(node as never, local as never, exchange as never, {
      fanout: Number.NaN, provide: false, timeoutMs: 5_000,
    });
    await expect(net.get(CID)).resolves.toBeUndefined();
    expect(asked).toHaveLength(32);
  });
});
