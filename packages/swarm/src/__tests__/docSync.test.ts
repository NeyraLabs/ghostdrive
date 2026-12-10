import { describe, expect, it } from 'vitest';
import type { Libp2p, PeerId } from '@libp2p/interface';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { base64urlEncode, type DocHead, type KeyRing } from '@ghostdrive/protocol';
import { DocSync } from '../docSync.js';
import type { RendezvousEntry } from '../rendezvous.js';

const te = new TextEncoder();
const td = new TextDecoder();

describe('presence rounds over a rendezvous table', () => {
  it('skips a malformed entry instead of aborting the round, so a sibling listed after it still merges', async () => {
    const own = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(1)));
    const sibling = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(2)));
    const server = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(3)));
    const node = {
      peerId: own,
      getPeers: () => [server],
      getMultiaddrs: () => [],
      getConnections: () => [],
      dialProtocol: async () => { throw new Error('no connection in this test'); },
      handle: async () => undefined,
      unhandle: async () => undefined,
      contentRouting: {
        provide: async () => undefined,
        findProviders: async function* (): AsyncGenerator<never> { /* nobody in the DHT */ },
      },
    } as unknown as Libp2p;
    // A ring whose seal is plain JSON: enough to exercise the presence loop without real keys.
    const keys = {
      keyId: 'ring-1',
      rendezvous: async () => new Uint8Array(32).fill(9),
      sealSync: async (value: unknown) => te.encode(JSON.stringify(value)),
      openSync: async (sealed: Uint8Array) => JSON.parse(td.decode(sealed)) as unknown,
    } as unknown as KeyRing;
    const merged: (readonly DocHead[])[] = [];
    const sync = new DocSync(node, {
      keys,
      localHeads: async () => [],
      onRemote: async (docs) => { merged.push(docs); },
      presenceEveryMs: 0,
      discoverEveryMs: 3_600_000,
    });
    await sync.start();
    try {
      const announcement = { v: 1, peer: sibling.toString(), docs: [{ docId: 'doc-1', heads: [], changes: [] }] };
      const entries: RendezvousEntry[] = [
        // A reply comes from any connected peer: a blob that is not canonical base64url…
        { id: 'not-a-peer', addrs: [], blob: '!!!not-base64url!!!' },
        // …and an id that is not a peer id, carrying a blob that does open (an older build named no sender).
        { id: 'also-not-a-peer', addrs: [], blob: base64urlEncode(te.encode(JSON.stringify({ v: 1, docs: [] }))) },
        { id: sibling.toString(), addrs: [], blob: base64urlEncode(te.encode(JSON.stringify(announcement))) },
      ];
      sync.rendezvous.candidates = (): PeerId[] => [server];
      sync.rendezvous.ask = async (_server, _key, register) => (register ? entries : []);
      expect(await sync.presence()).toBe(1);
      expect(merged).toHaveLength(1);
      expect(merged[0]?.[0]?.docId).toBe('doc-1');
      expect(sync.stats.foreign).toBe(2);
    } finally {
      await sync.stop();
    }
  });
});
