import { describe, expect, it } from 'vitest';
import { BlockExchange, BLOCK_PROTOCOL_V11 } from './exchange.js';

describe('legacy peer memory', () => {
  it('evicts the least recently seen legacy peer past the cap', async () => {
    const protocols: string[] = [];
    const node = {
      getConnections: () => [{
        status: 'open',
        limits: undefined,
        newStream: async (protocol: string) => {
          protocols.push(protocol);
          const err = new Error(protocol === BLOCK_PROTOCOL_V11 ? 'unsupported' : 'unreachable');
          if (protocol === BLOCK_PROTOCOL_V11) err.name = 'UnsupportedProtocolError';
          throw err;
        },
      }],
    } as never;
    const exchange = new BlockExchange(node, {} as never);
    const peer = (i: number) => ({ toString: () => `peer-${i}` }) as never;
    for (let i = 0; i <= 1024; i++) await exchange.fetchManyFrom(peer(i), ['cid']);
    protocols.length = 0;
    // peer-0 was evicted, so the want-list protocol is tried again; the newest peer goes straight to legacy.
    await exchange.fetchManyFrom(peer(0), ['cid']);
    expect(protocols).toContain(BLOCK_PROTOCOL_V11);
    protocols.length = 0;
    await exchange.fetchManyFrom(peer(1024), ['cid']);
    expect(protocols).not.toContain(BLOCK_PROTOCOL_V11);
  });
});
