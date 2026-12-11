import { describe, expect, it } from 'vitest';
import { DocSync } from './docSync.js';

const te = new TextEncoder();
const td = new TextDecoder();

// A ring whose seal is plain JSON tagged with its key id: a frame opens only under its own ring,
// which is the property exchange() has to check the answer against.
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

describe('DocSync.exchange', () => {
  it('an answer sealed for another ring does not count as holding the ring asked about', async () => {
    const node = {
      peerId: { toString: () => 'me' },
      getPeers: () => [],
      getMultiaddrs: () => [],
      getConnections: () => [],
      dialProtocol: async () => { throw new Error('no connection in this test'); },
    };
    const primaryMerged: unknown[] = [];
    const groupMerged: unknown[] = [];
    const primary = ring('primary', primaryMerged);
    const sync = new DocSync(node as never, { ...primary, presenceEveryMs: 0 } as never);
    sync.addRing(ring('group', groupMerged) as never);
    const peer = { toString: () => 'peer-1' };
    const internals = sync as unknown as {
      accept(r: unknown, a: unknown, p: unknown): Promise<void>;
      roundTrip: () => Promise<Uint8Array>;
    };
    // The peer was a sibling of the primary ring; it now answers a primary exchange with a
    // group-sealed announcement (it holds the group ring, and no longer proves the primary).
    await internals.accept(primary, { v: 1, docs: [] }, peer);
    expect(sync.siblingsOf('primary').has('peer-1')).toBe(true);
    primaryMerged.length = 0;
    internals.roundTrip = async () => te.encode(JSON.stringify({
      v: 1, peer: 'peer-1', ring: 'group', docs: [{ docId: 'group-doc', heads: [], changes: [] }],
    }));

    await expect(sync.exchange(peer as never)).resolves.toBe(false);

    // Nothing merged under either ring, and the peer is dropped from the primary siblings
    // instead of being kept there by an answer that proved a different ring.
    expect(primaryMerged).toHaveLength(0);
    expect(groupMerged).toHaveLength(0);
    expect(sync.siblingsOf('primary').has('peer-1')).toBe(false);
    expect(sync.siblingsOf('group').has('peer-1')).toBe(false);
    expect(sync.siblings.has('peer-1')).toBe(false);

    // An answer sealed for the ring asked about still counts and merges.
    internals.roundTrip = async () => te.encode(JSON.stringify({
      v: 1, peer: 'peer-1', ring: 'primary', docs: [{ docId: 'own-doc', heads: [], changes: [] }],
    }));
    await expect(sync.exchange(peer as never)).resolves.toBe(true);
    expect(primaryMerged).toHaveLength(1);
    expect(sync.siblingsOf('primary').has('peer-1')).toBe(true);
  });
});
