import { describe, expect, it, vi } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
const BYTES = new Uint8Array([4, 5, 6]);

function store(putFails: boolean) {
  const peer = { toString: () => 'peer-1', equals: () => false };
  const provide = vi.fn(async () => undefined);
  const onAnnounced = vi.fn();
  const node = {
    peerId: { toString: () => 'self', equals: () => false },
    getPeers: () => [peer],
    contentRouting: {
      provide,
      findProviders: async function* (): AsyncIterable<never> { /* no DHT providers */ },
    },
    peerStore: { merge: async () => undefined },
  };
  const blocks = new Map<string, Uint8Array>();
  const local = {
    put: async (cid: string, bytes: Uint8Array): Promise<void> => {
      if (putFails) throw new Error('quota exceeded');
      blocks.set(cid, bytes);
    },
    get: async (cid: string): Promise<Uint8Array | undefined> => blocks.get(cid),
    has: async (cid: string): Promise<boolean> => blocks.has(cid),
    delete: async (cid: string): Promise<void> => { blocks.delete(cid); },
    keys: async function* (): AsyncIterable<string> { yield* blocks.keys(); },
  };
  const exchange = {
    fetchManyFrom: vi.fn(async () => new Map([[CID, BYTES]])),
    takeTransportFailure: () => false,
  };
  const net = new NetworkBlockstore(node as never, local, exchange as never, { onAnnounced });
  return { net, provide, onAnnounced };
}

describe('announcing a fetched block', () => {
  it('does not announce a block the local store failed to keep', async () => {
    const { net, provide, onAnnounced } = store(true);
    // The reader still gets its block; only the provider record must not claim we hold it.
    await expect(net.get(CID)).resolves.toEqual(BYTES);
    await Promise.resolve();
    expect(provide).not.toHaveBeenCalled();
    expect(onAnnounced).not.toHaveBeenCalled();
  });

  it('announces a block that was stored', async () => {
    const { net, provide, onAnnounced } = store(false);
    await expect(net.get(CID)).resolves.toEqual(BYTES);
    await vi.waitFor(() => expect(onAnnounced).toHaveBeenCalledWith(CID, false));
    expect(provide).toHaveBeenCalledTimes(1);
  });
});
