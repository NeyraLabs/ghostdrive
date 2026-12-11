import { describe, expect, it } from 'vitest';
import { BlockExchange } from './exchange.js';

describe('transport failure memory', () => {
  it('evicts the least recently seen failure past the cap, so a caller that never asks cannot grow it for good', async () => {
    const node = {
      getConnections: () => [{
        status: 'open',
        limits: undefined,
        newStream: async () => { throw new Error('connection reset'); },
      }],
    } as never;
    const exchange = new BlockExchange(node, {} as never);
    const peer = (i: number) => ({ toString: () => `peer-${i}` }) as never;
    // Nobody calls takeTransportFailure here, as on the DHT path in networkBlockstore.ts.
    for (let i = 0; i <= 1024; i++) await exchange.fetchManyFrom(peer(i), ['cid']);
    expect(exchange.takeTransportFailure(peer(0))).toBe(false); // evicted
    expect(exchange.takeTransportFailure(peer(1024))).toBe(true); // newest still remembered
  });
});
