import { describe, expect, it, vi } from 'vitest';
import { NetworkBlockstore } from './networkBlockstore.js';

const GOOD = 'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq';

describe('re-announcing local blocks', () => {
  it('skips a stray non-CID key instead of stopping the pass before the real blocks', async () => {
    const provide = vi.fn(async () => undefined);
    const node = { peerId: { toString: () => 'me' }, contentRouting: { provide } };
    const local = {
      get: async () => undefined,
      put: async () => undefined,
      has: async () => false,
      delete: async () => undefined,
      keys: async function* () { yield 'not-a-cid'; yield GOOD; },
    };
    const exchange = { fetchManyFrom: async () => new Map(), takeTransportFailure: () => false };
    const net = new NetworkBlockstore(node as never, local as never, exchange as never);
    await expect(net.reprovideAll()).resolves.toBe(1);
    expect(provide).toHaveBeenCalledTimes(1);
    expect((provide.mock.calls[0] as unknown as [{ toString(): string }])[0].toString()).toBe(GOOD);
  });
});
