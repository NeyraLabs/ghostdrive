import { describe, expect, it } from 'vitest';
import { DocSync } from './docSync.js';

const te = new TextEncoder();
const td = new TextDecoder();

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

describe('accepting an announcement', () => {
  it('a ring removed after its frame opened does not merge or resurrect its siblings', async () => {
    const node = { peerId: { toString: () => 'me' }, getPeers: () => [], getMultiaddrs: () => [] };
    const primaryMerged: unknown[] = [];
    const groupMerged: unknown[] = [];
    const primary = ring('primary', primaryMerged);
    const group = ring('group', groupMerged);
    const sync = new DocSync(node as never, { ...primary, presenceEveryMs: 0 } as never);
    sync.addRing(group as never);
    const peer = { toString: () => 'peer-1' };
    const internals = sync as unknown as { accept(r: unknown, a: unknown, p: unknown): Promise<void> };
    const announcement = { v: 1, docs: [{ docId: 'group-doc', heads: [], changes: [] }] };

    // serve() queues merges behind earlier ones and exchange()/presence() await opening a
    // frame, so accept() can run after removeRing() for a frame that opened before it.
    sync.removeRing('group');
    await internals.accept(group, announcement, peer);

    expect(groupMerged).toHaveLength(0);
    expect(sync.siblingsOf('group').size).toBe(0);
    expect(sync.siblings.has('peer-1')).toBe(false);
    expect(sync.stats.received).toBe(0);

    // Re-adding the ring does not inherit the stale sibling, and accepting works again.
    sync.addRing(group as never);
    expect(sync.siblingsOf('group').size).toBe(0);
    await internals.accept(group, announcement, peer);
    expect(groupMerged).toHaveLength(1);
    expect(sync.siblingsOf('group').has('peer-1')).toBe(true);
  });
});
