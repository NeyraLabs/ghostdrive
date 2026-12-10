import { describe, expect, it } from 'vitest';
import { BlockExchange, BLOCK_PROTOCOL_V11 } from '../exchange.js';

describe('legacy peer transport failures', () => {
  it('reports a broken legacy dial as a transport failure, not a "not found"', async () => {
    let cancel: (() => void) | undefined;
    const node = {
      getConnections: () => [{
        status: 'open',
        limits: undefined,
        newStream: async (protocol: string) => {
          if (protocol === BLOCK_PROTOCOL_V11) {
            const err = new Error('unsupported');
            err.name = 'UnsupportedProtocolError';
            throw err;
          }
          cancel?.();
          throw new Error('connection reset');
        },
      }],
    } as never;
    const exchange = new BlockExchange(node, {} as never);
    const peer = { toString: () => 'peer-1' } as never;
    // The want-list protocol is unsupported, so this goes one block per stream and the dial breaks.
    expect((await exchange.fetchManyFrom(peer, ['cid'])).size).toBe(0);
    expect(exchange.takeTransportFailure(peer)).toBe(true);
    expect(exchange.takeTransportFailure(peer)).toBe(false); // reading clears it
    // A request the caller cancelled is not a transport failure.
    const ctl = new AbortController();
    cancel = () => ctl.abort();
    await exchange.fetchManyFrom(peer, ['cid'], 10_000, { signal: ctl.signal });
    expect(exchange.takeTransportFailure(peer)).toBe(false);
  });
});
