import { describe, expect, it } from 'vitest';
import { BLOCK_PROTOCOL, BLOCK_PROTOCOL_V11, BlockExchange, MAX_WANT } from './exchange.js';

describe('legacy block fetch', () => {
  it('asks a legacy peer in MAX_WANT batches, not one stream per CID at once', async () => {
    let current = 0;
    let peak = 0;
    let legacyDials = 0;
    const node = {
      getConnections: () => [],
      dialProtocol: async (_peer: unknown, protocol: string) => {
        if (protocol === BLOCK_PROTOCOL_V11) {
          const err = new Error('unsupported');
          err.name = 'UnsupportedProtocolError';
          throw err;
        }
        expect(protocol).toBe(BLOCK_PROTOCOL);
        legacyDials += 1;
        current += 1;
        peak = Math.max(peak, current);
        await new Promise((r) => setTimeout(r, 5));
        current -= 1;
        throw new Error('no block');
      },
    };
    const exchange = new BlockExchange(node as never, {} as never);
    const peer = { toString: () => '12D3legacy' } as never;
    const cids = Array.from({ length: MAX_WANT * 3 + 8 }, (_, i) => `cid-${i}`);
    const got = await exchange.fetchManyFrom(peer, cids, 1_000);
    expect(got.size).toBe(0);
    expect(legacyDials).toBe(cids.length);
    expect(peak).toBeLessThanOrEqual(MAX_WANT);
    expect(peak).toBeGreaterThan(1);
  });
});
