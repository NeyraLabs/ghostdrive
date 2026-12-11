import { describe, expect, it } from 'vitest';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { base64urlEncode } from '@ghostdrive/protocol';
import { DocSync } from './docSync.js';
import type { RendezvousEntry } from './rendezvous.js';

const te = new TextEncoder();
const td = new TextDecoder();

// A ring whose seal is plain JSON tagged with its key id: a blob opens only under its own ring.
function ring(keyId: string, merged: unknown[]) {
  return {
    keys: {
      keyId,
      rendezvous: async () => new Uint8Array(32).fill(keyId.charCodeAt(0)),
      sealSync: async (value: unknown) => te.encode(JSON.stringify({ ...(value as object), ring: keyId })),
      openSync: async (sealed: Uint8Array) => {
        const value = JSON.parse(td.decode(sealed)) as { ring?: string };
        if (value.ring !== keyId) throw new Error('not this ring');
        return value;
      },
    },
    localHeads: async () => [],
    onRemote: async (docs: unknown) => { merged.push(docs); },
  };
}

describe('DocSync.presence', () => {
  it('a blob sealed for another ring is not merged under the ring whose key was asked', async () => {
    const own = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(1)));
    const sibling = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(2)));
    const server = peerIdFromPrivateKey(await generateKeyPairFromSeed('Ed25519', new Uint8Array(32).fill(3)));
    const node = {
      peerId: own,
      getPeers: () => [server],
      getMultiaddrs: () => [],
      getConnections: () => [],
      dialProtocol: async () => { throw new Error('no connection in this test'); },
    };
    const primaryMerged: unknown[] = [];
    const groupMerged: unknown[] = [];
    const sync = new DocSync(node as never, { ...ring('primary', primaryMerged), presenceEveryMs: 0 } as never);
    sync.addRing(ring('group', groupMerged) as never);
    (sync as unknown as { running: boolean }).running = true;
    // The same group-sealed entry comes back under every ring's rendezvous key (a node handing
    // out an entry filed under another key, or a peer registering it there). It is an answer
    // for the group ring only: under the primary key it must not merge, or the group round
    // merges the same heads a second time.
    const entry: RendezvousEntry = {
      id: sibling.toString(),
      addrs: [],
      blob: base64urlEncode(te.encode(JSON.stringify({
        v: 1, peer: sibling.toString(), ring: 'group', docs: [{ docId: 'group-doc', heads: [], changes: [] }],
      }))),
    };
    sync.rendezvous.candidates = () => [server];
    sync.rendezvous.ask = async (_server, _key, register) => (register ? [entry] : []);

    await expect(sync.presence()).resolves.toBe(1);

    expect(primaryMerged).toHaveLength(0);
    expect(groupMerged).toHaveLength(1);
    expect(sync.stats.foreign).toBe(1);
    expect(sync.siblingsOf('group').has(sibling.toString())).toBe(true);
    expect(sync.siblingsOf('primary').has(sibling.toString())).toBe(false);
  });
});
