import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptFromChain } from '../repair.js';

const OWNER = '0x1111111111111111111111111111111111111111';
const PROVIDER = '0x2222222222222222222222222222222222222222';
const VAULT = '0x3333333333333333333333333333333333333333';
const ESCROW = '0x4444444444444444444444444444444444444444';
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

const body = {
  owner: OWNER,
  vault: VAULT,
  escrow: ESCROW,
  budgetId: 'ab'.repeat(32),
  graceMs: 1000,
  uniqueReplicas: false,
  shards: [0, 1].map((index) => ({ index, root: 'aa', dealId: '1', provider: PROVIDER, endpoint: 'ep' })),
};
const shard = (index: number) => ({ index, dealId: 1n });

function fakeChain() {
  const counts = { blockNumber: 0, logs: 0 };
  const pc = {
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) =>
      blockNumber === undefined
        ? { number: 100_000n, timestamp: 1_000_000n }
        : { number: blockNumber, timestamp: 1_000_000n - (100_000n - blockNumber) * 2n },
    getBlockNumber: async () => { counts.blockNumber += 1; return 100_000n; },
    getLogs: async () => { counts.logs += 1; return []; },
  };
  return { pc, counts };
}

afterEach(() => vi.restoreAllMocks());

describe('adoptFromChain shared scan', () => {
  it('two failed shards share one scan, and it rescans after the TTL', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { pc, counts } = fakeChain();
    const adopt = adoptFromChain(pc as never, body as never);
    expect(await adopt({} as never, shard(0) as never)).toBeNull();
    expect(await adopt({} as never, shard(1) as never)).toBeNull();
    // On main each shard rescans the whole lookback: blockNumber would be 2.
    expect(counts.blockNumber).toBe(1);
    const logsAfterOneScan = counts.logs;
    expect(logsAfterOneScan).toBeGreaterThan(0);
    now += 16_000;
    expect(await adopt({} as never, shard(0) as never)).toBeNull();
    expect(counts.blockNumber).toBe(2);
    expect(counts.logs).toBe(logsAfterOneScan * 2);
  });

  it('concurrent calls share the in-flight scan', async () => {
    const { pc, counts } = fakeChain();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const getBlockNumber = pc.getBlockNumber;
    pc.getBlockNumber = async () => { await gate; return getBlockNumber(); };
    const adopt = adoptFromChain(pc as never, body as never);
    const both = Promise.all([
      adopt({} as never, shard(0) as never),
      adopt({} as never, shard(1) as never),
    ]);
    await tick();
    release();
    expect(await both).toEqual([null, null]);
    expect(counts.blockNumber).toBe(1);
  });

  it('a failed scan is not cached', async () => {
    const { pc, counts } = fakeChain();
    const getBlockNumber = pc.getBlockNumber;
    let fail = true;
    pc.getBlockNumber = async () => {
      if (fail) { counts.blockNumber += 1; throw new Error('rate limited'); }
      return getBlockNumber();
    };
    const adopt = adoptFromChain(pc as never, body as never);
    await expect(adopt({} as never, shard(0) as never)).rejects.toThrow('rate limited');
    fail = false;
    expect(await adopt({} as never, shard(0) as never)).toBeNull();
    expect(counts.blockNumber).toBe(2);
  });
});
