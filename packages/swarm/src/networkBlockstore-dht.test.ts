import { describe, expect, it } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

// The empty block's CID (docs/PROTOCOL-V3.md): fromDht parses it before asking the DHT.
const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

describe('providers from the DHT', () => {
  it('does not let a repeated provider spend the fanout or be asked twice', async () => {
    const peer = (id: string) => ({ toString: () => id, equals: (other: { toString(): string }) => other.toString() === id });
    const a = peer('peer-a');
    const b = peer('peer-b');
    const asked: string[] = [];
    const node = {
      peerId: peer('self'),
      getPeers: () => [],
      contentRouting: {
        provide: async () => undefined,
        findProviders: async function* () {
          // One provider named twice, then another holder: with a fanout of two the repeat used to fill
          // the list, so peer-b was never asked and peer-a was asked for the same block twice.
          yield { id: a, multiaddrs: [] };
          yield { id: a, multiaddrs: [] };
          yield { id: b, multiaddrs: [] };
        },
      },
      peerStore: { merge: async () => undefined },
    };
    const local = {
      put: async () => undefined,
      get: async () => undefined,
      has: async () => false,
      delete: async () => undefined,
      keys: async function* (): AsyncGenerator<string> { /* empty */ },
    };
    const exchange = {
      fetchManyFrom: async (p: { toString(): string }) => { asked.push(p.toString()); return new Map(); },
      takeTransportFailure: () => false,
    };
    const net = new NetworkBlockstore(node as never, local as never, exchange as never, { fanout: 2, provide: false, timeoutMs: 5_000 });
    await expect(net.get(CID)).resolves.toBeUndefined();
    expect([...asked].sort()).toEqual(['peer-a', 'peer-b']);
  });
});
