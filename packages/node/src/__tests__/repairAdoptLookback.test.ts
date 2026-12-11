import { describe, expect, it } from 'vitest';
import { adoptFromChain } from '../repair.js';

describe('adoptFromChain', () => {
  it('a NaN lookback or grace falls back to the usual window instead of throwing', async () => {
    let logs = 0;
    const publicClient = {
      getBlock: async ({ blockTag }: { blockTag?: string }) => (blockTag === 'latest'
        ? { number: 2000n, timestamp: 2_000_000n } : { number: 1000n, timestamp: 1_998_000n }),
      getBlockNumber: async () => 2000n,
      getLogs: async () => { logs++; return []; },
    };
    const ticket = {
      vault: '0x' + '3'.repeat(40), escrow: '0x' + '1'.repeat(40), owner: '0x' + '4'.repeat(40),
      budgetId: '11'.repeat(32), graceMs: NaN, shards: [{ index: 0, root: '22'.repeat(32) }],
    };
    const adopt = adoptFromChain(publicClient as never, ticket as never, { lookbackMs: NaN });
    await expect(adopt({} as never, { index: 0, dealId: 1n } as never)).resolves.toBeNull();
    expect(logs).toBeGreaterThan(0);
  });
});
