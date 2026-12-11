import { describe, expect, it } from 'vitest';
import { DocSync } from './docSync.js';

/** A DocSync with five connected peers that refuse the rendezvous protocol; counts stream attempts. */
async function presenceAttempts(presenceServers: number): Promise<number> {
  let attempts = 0;
  const peers = Array.from({ length: 5 }, (_, i) => ({ toString: () => `peer-${i}` }));
  const node = {
    peerId: { toString: () => 'self' },
    handle: async () => undefined,
    unhandle: async () => undefined,
    getPeers: () => peers,
    getMultiaddrs: () => [],
    getConnections: () => [],
    dialProtocol: async () => {
      attempts += 1;
      const err = new Error('unsupported');
      err.name = 'UnsupportedProtocolError';
      throw err;
    },
    contentRouting: {
      provide: async () => undefined,
      findProviders: async function* () { /* nobody */ },
    },
    peerStore: { merge: async () => undefined },
  };
  const keys = {
    keyId: 'ring-1',
    rendezvous: async () => new Uint8Array(32).fill(3),
    sealSync: async () => new Uint8Array([9]),
    openSync: async () => { throw new Error('not this ring'); },
  };
  const sync = new DocSync(node as never, {
    keys: keys as never,
    localHeads: async () => [],
    onRemote: async () => undefined,
    discoverEveryMs: 60_000,
    presenceEveryMs: 0,
    presenceServers,
  });
  await sync.start();
  try {
    await sync.presence();
  } finally {
    await sync.stop();
  }
  return attempts;
}

describe('DocSync presenceServers', () => {
  it('a negative count asks nobody instead of almost every candidate', async () => {
    // slice(0, -1) of five candidates is four servers: a count of -1 used to ask nearly
    // everyone, for both days, instead of nobody.
    expect(await presenceAttempts(-1)).toBe(0);
    expect(await presenceAttempts(0)).toBe(0);
  });

  it('a fractional count rounds down and NaN is the default count', async () => {
    // Each server is asked for today and yesterday: two attempts per server.
    expect(await presenceAttempts(2.5)).toBe(4);
    expect(await presenceAttempts(Number.NaN)).toBe(6);
  });
});
