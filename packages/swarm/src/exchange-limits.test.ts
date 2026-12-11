import { describe, expect, it } from 'vitest';
import { BlockExchange, BlockStatus, type BlockExchangeOptions } from './exchange.js';

function exchange(options: BlockExchangeOptions): BlockExchange {
  const node = { handle: async () => undefined, unhandle: async () => undefined };
  const local = {
    get: async () => new Uint8Array([1]),
    put: async () => undefined,
    has: async () => true,
    delete: async () => undefined,
    keys: async function* () { /* none */ },
  };
  return new BlockExchange(node as never, local as never, options);
}

const answer = (ex: BlockExchange): Promise<Uint8Array> =>
  (ex as unknown as { answer(cid: string, peer: string): Promise<Uint8Array> }).answer('not-a-cid', 'peer-1');

describe('BlockExchange serve limits', () => {
  it('an unusable request or concurrency cap falls back instead of rate-limiting every block', async () => {
    // 'not-a-cid' is answered NotFound once the limits let it through; RateLimited here means
    // the cap refused a block before it was even looked at.
    for (const options of [
      { maxRequestsPer10s: 0 }, { maxRequestsPer10s: -1 }, { maxRequestsPer10s: Number.NaN },
      { maxConcurrentServes: 0 }, { maxConcurrentServes: -1 },
    ]) {
      const frame = await answer(exchange(options));
      expect(frame[0], JSON.stringify(options)).toBe(BlockStatus.NotFound);
    }
  });

  it('keeps an explicit usable cap', async () => {
    const frame = await answer(exchange({ maxRequestsPer10s: 1, maxConcurrentServes: 1 }));
    expect(frame[0]).toBe(BlockStatus.NotFound);
    const limited = exchange({ maxRequestsPer10s: 1 });
    await answer(limited);
    expect((await answer(limited))[0]).toBe(BlockStatus.RateLimited);
  });
});
