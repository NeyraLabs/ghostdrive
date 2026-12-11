import { describe, expect, it } from 'vitest';
import { DocSync } from './docSync.js';

const te = new TextEncoder();
const td = new TextDecoder();

// A ring whose seal is plain JSON tagged with its key id, so a test can tell which ring a
// registered presence blob belongs to.
function ring(keyId: string) {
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
    onRemote: async () => undefined,
  };
}

describe('DocSync.presence', () => {
  it('does not register a ring removed while the round was running', async () => {
    const node = {
      peerId: { toString: () => 'me' },
      getPeers: () => [],
      getMultiaddrs: () => [],
      getConnections: () => [],
      dialProtocol: async () => { throw new Error('no connection in this test'); },
    };
    const sync = new DocSync(node as never, { ...ring('primary'), presenceEveryMs: 0 } as never);
    sync.addRing(ring('group') as never);
    (sync as unknown as { running: boolean }).running = true;
    const registered: string[] = [];
    sync.rendezvous.candidates = () => [{ toString: () => 'server' }] as never;
    sync.rendezvous.ask = async (_server, _key, register) => {
      if (register) {
        registered.push((JSON.parse(td.decode(register.blob)) as { ring: string }).ring);
        // The group is left while the primary ring's round is still in flight: the snapshot
        // the loop is walking still holds the group ring.
        sync.removeRing('group');
      }
      return [];
    };

    await sync.presence();

    // Only the primary ring's sealed heads were registered with the rendezvous node; the
    // removed ring's were not published after it was removed.
    expect(registered).toEqual(['primary']);
  });
});
