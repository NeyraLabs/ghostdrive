import { describe, expect, it } from 'vitest';
import { BLOCK_PROTOCOL, BLOCK_PROTOCOL_V11, BlockExchange } from './exchange.js';

describe('BlockExchange.start', () => {
  it('rolls back the protocol that registered when the next one fails, so start can be retried', async () => {
    const handled = new Set<string>();
    let failOn: string | undefined = BLOCK_PROTOCOL_V11;
    const node = {
      handle: async (p: string) => {
        if (p === failOn) throw new Error('handler refused');
        handled.add(p);
      },
      unhandle: async (p: string) => { handled.delete(p); },
    };
    const exchange = new BlockExchange(node as never, {} as never);
    await expect(exchange.start()).rejects.toThrow('handler refused');
    // Nothing keeps serving unseen behind the caller's back.
    expect([...handled]).toEqual([]);
    failOn = undefined;
    await exchange.start();
    expect([...handled].sort()).toEqual([BLOCK_PROTOCOL, BLOCK_PROTOCOL_V11].sort());
  });
});
