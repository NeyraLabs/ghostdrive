import { describe, expect, it, vi } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

const CID = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

class MemStore {
  readonly blocks = new Map<string, Uint8Array>();
  async put(cid: string, bytes: Uint8Array): Promise<void> { this.blocks.set(cid, bytes); }
  async get(cid: string): Promise<Uint8Array | undefined> { return this.blocks.get(cid); }
  async has(cid: string): Promise<boolean> { return this.blocks.has(cid); }
  async delete(cid: string): Promise<void> { this.blocks.delete(cid); }
  async *keys(): AsyncIterable<string> { yield* this.blocks.keys(); }
}

/** A store whose DHT lookup hangs on `gate`, so a put can land while a get is still asking. */
function gatedStore() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const state = { dhtAsked: false };
  const node = {
    peerId: { toString: () => 'self', equals: () => false },
    getPeers: () => [],
    contentRouting: {
      provide: vi.fn(async () => undefined),
      findProviders: async function* (): AsyncIterable<never> {
        state.dhtAsked = true;
        await gate;
      },
    },
    peerStore: { merge: async () => undefined },
  };
  const exchange = {
    fetchManyFrom: vi.fn(async () => new Map<string, Uint8Array>()),
    takeTransportFailure: () => false,
  };
  const net = new NetworkBlockstore(node as never, new MemStore(), exchange as never, { provide: false });
  return { net, release, state };
}

describe('a put landing while a get is asking the swarm', () => {
  it('the get resolves with the block that arrived locally instead of reporting a miss', async () => {
    const { net, release, state } = gatedStore();
    const bytes = new Uint8Array([1, 2, 3]);
    const reading = net.get(CID);
    await vi.waitFor(() => expect(state.dhtAsked).toBe(true));
    await net.put(CID, bytes);
    release();
    await expect(reading).resolves.toEqual(bytes);
  });

  it('a get nobody satisfies still resolves undefined', async () => {
    const { net, release, state } = gatedStore();
    const reading = net.get(CID);
    await vi.waitFor(() => expect(state.dhtAsked).toBe(true));
    release();
    await expect(reading).resolves.toBeUndefined();
  });
});
