import { describe, expect, it, vi } from 'vitest';

vi.mock('@ghostdrive/protocol', () => ({
  cidFromDigest: () => 'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq',
  paddedWrites: { presence: false },
}));
vi.mock('./rendezvous.js', () => ({
  decodeBlob: () => new Uint8Array(),
  MAX_BLOB_BYTES: 32 * 1024,
  RendezvousClient: class {
    candidates(): never[] { return []; }
    async ask(): Promise<never[]> { return []; }
  },
}));

import { DocSync } from './docSync.js';

function ring(keyId: string, rendezvous: () => Promise<Uint8Array>) {
  return {
    keys: {
      keyId,
      rendezvous: vi.fn(rendezvous),
      sealSync: async () => new Uint8Array(),
      openSync: async () => { throw new Error('not this ring'); },
    },
    localHeads: vi.fn(async () => []),
    onRemote: async () => undefined,
  };
}

function makeSync() {
  const provide = vi.fn(async () => undefined);
  const node = {
    peerId: { toString: () => 'me', equals: () => false },
    handle: async () => undefined,
    unhandle: async () => undefined,
    getPeers: () => [],
    getMultiaddrs: () => [],
    contentRouting: {
      provide,
      findProviders: async function* () { /* nobody */ },
    },
  };
  const broken = ring('broken', async () => { throw new Error('keys unreadable'); });
  const healthy = ring('healthy', async () => new Uint8Array(32));
  const sync = new DocSync(node as never, { ...broken, presenceEveryMs: 0 } as never);
  sync.addRing(healthy as never);
  (sync as unknown as { running: boolean }).running = true;
  return { sync, broken, healthy, provide };
}

describe('syncing several rings at once', () => {
  it('one ring failing discovery does not stop the other rings', async () => {
    const { sync, healthy, provide } = makeSync();
    await expect(sync.discover()).resolves.toBe(0);
    expect(healthy.keys.rendezvous).toHaveBeenCalled();
    expect(provide).toHaveBeenCalled();
  });

  it('one ring failing a presence round does not stop the other rings', async () => {
    const { sync, healthy } = makeSync();
    await expect(sync.presence()).resolves.toBe(0);
    expect(healthy.localHeads).toHaveBeenCalled();
  });
});
