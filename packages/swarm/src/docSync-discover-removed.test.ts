import { describe, expect, it } from 'vitest';
import { DocSync, type SyncRing } from './docSync.js';

const peer = (id: string) => ({ toString: () => id, equals: (o: { toString(): string }) => o.toString() === id });

describe('DocSync discovery and removed rings', () => {
  it('does not provide or exchange under a ring removed while an earlier ring was discovering', async () => {
    const provided: string[] = [];
    const exchanged: string[] = [];
    const node = {
      peerId: peer('self'),
      getPeers: () => [],
      getMultiaddrs: () => [],
      handle: async () => undefined,
      unhandle: async () => undefined,
      contentRouting: {
        provide: async (cid: unknown) => { provided.push(String(cid)); },
        findProviders: async function* () { yield { id: peer('sibling'), multiaddrs: [] }; },
      },
      peerStore: { merge: async () => undefined },
    };
    const ring = (keyId: string): SyncRing => ({
      keys: {
        keyId,
        rendezvous: async (day: number) => `${keyId}-${day}`,
        sealSync: async () => new Uint8Array(),
        openSync: async () => { throw new Error('not this ring'); },
      },
      localHeads: async () => [],
      onRemote: async () => undefined,
    }) as unknown as SyncRing;
    const sync = new DocSync(node as never, { ...ring('primary'), presenceEveryMs: 0 });
    sync.addRing(ring('group'));
    (sync as unknown as { running: boolean }).running = true;
    (sync as unknown as { exchange: (p: unknown, r: SyncRing) => Promise<boolean> }).exchange = async (_p, r) => {
      exchanged.push(r.keys.keyId);
      if (r.keys.keyId === 'primary') sync.removeRing('group');
      return true;
    };

    await sync.discover();

    expect(exchanged).toEqual(['primary']);
    expect(provided.some((cid) => cid.startsWith('group'))).toBe(false);
  });
});
