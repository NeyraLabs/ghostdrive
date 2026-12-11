import { describe, expect, it } from 'vitest';
import { BlockExchange } from './exchange.js';

/** An older peer: it refuses the want-list protocol, so blocks are asked one stream at a time. */
function legacyPeer(): { exchange: BlockExchange; attempts: () => number } {
  let attempts = 0;
  const node = {
    getConnections: () => [],
    dialProtocol: async () => {
      attempts += 1;
      const err = new Error('unsupported');
      err.name = 'UnsupportedProtocolError';
      throw err;
    },
  };
  const local = { get: async () => undefined, put: async () => undefined, has: async () => false, delete: async () => undefined, keys: async function* () { /* empty */ } };
  return { exchange: new BlockExchange(node as never, local as never), attempts: () => attempts };
}

const peer = { toString: () => 'peer-1' } as never;

describe('fetchManyFrom with a repeated CID', () => {
  it('asks for each CID once, however often the caller listed it', async () => {
    // A file can hold the same block many times over. One want-list attempt, then the
    // legacy fallback: a single stream for the one distinct CID, not one per repeat.
    const { exchange, attempts } = legacyPeer();
    expect((await exchange.fetchManyFrom(peer, ['cid-a', 'cid-a', 'cid-a'])).size).toBe(0);
    expect(attempts()).toBe(2);
  });

  it('still asks for every distinct CID', async () => {
    const { exchange, attempts } = legacyPeer();
    expect((await exchange.fetchManyFrom(peer, ['cid-a', 'cid-b', 'cid-a'])).size).toBe(0);
    expect(attempts()).toBe(3);
  });
});
