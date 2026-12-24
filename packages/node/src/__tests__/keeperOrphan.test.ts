import { describe, expect, it } from 'vitest';
import { ShardKeeper, type KeeperMemory, type PendingOrphan } from '../replacement.js';

const OWNER = '0x00000000000000000000000000000000000000aa';
const PROVIDER = '0x00000000000000000000000000000000000000bb';
const ROOT = `0x${'ab'.repeat(32)}`;
const HASH = `0x${'cd'.repeat(32)}`;

function makeKeeper(opts: { receipt: 'absent' | 'success' | 'reverted'; logs?: unknown[]; status?: number; since?: number }) {
  const released: number[] = [];
  const cancelled: unknown[] = [];
  let saved: KeeperMemory | null = null;
  const orphan: PendingOrphan = {
    root: ROOT, hash: HASH, setId: 'set-1', index: 0, provider: PROVIDER, wallet: 3, since: opts.since ?? Date.now(),
  };
  const walletClient = {
    account: { address: OWNER },
    chain: undefined,
    writeContract: async (args: unknown) => {
      cancelled.push(args);
      return `0x${'ef'.repeat(32)}`;
    },
  };
  const deal = [OWNER, PROVIDER, OWNER, ROOT, 1n, 1n, 1n, 0n, 1n, 0n, 0n, 0, 0, opts.status ?? 0];
  const publicClient = {
    getTransactionReceipt: async () => {
      if (opts.receipt === 'absent') throw new Error('transaction not found');
      return { status: opts.receipt, logs: [] };
    },
    waitForTransactionReceipt: async () => ({ status: 'success', logs: [] }),
    getBlockNumber: async () => 10_000n,
    getBlock: async () => ({ timestamp: 0n }),
    getLogs: async () => opts.logs ?? [],
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === 'windowOf' ? [true, 0n, 9_999_999_999n] : deal,
  };
  const keeper = new ShardKeeper({
    publicClient, walletClient,
    escrow: '0x00000000000000000000000000000000000000cc',
    registry: '0x00000000000000000000000000000000000000dd',
    node: {}, network: {}, sets: [],
    dealWallets: {
      take: async () => null,
      client: () => walletClient,
      release: async (index: number) => { released.push(index); },
    },
    memory: { refusedUntil: {}, walletsSpent: {}, pendingOrphans: [orphan] },
    saveMemory: async (m: KeeperMemory) => { saved = m; },
  } as never);
  return { keeper, released, cancelled, saved: () => saved };
}
}

}

const landedLog = [{ args: { id: 9n, root: ROOT } }];

describe('watched createDeal orphans', () => {
  it('persists while the receipt is absent and no log proves it: no log is not settled', async () => {
    const { keeper, released, cancelled } = makeKeeper({ receipt: 'absent', logs: [] });
    await keeper.tick();
    expect(keeper.memory().pendingOrphans).toHaveLength(1);
    expect(released).toEqual([]); // the deal wallet stays busy
    expect(cancelled).toEqual([]);
  });

  it('cancels the deal when it lands Open after the timeout', async () => {
    const { keeper, cancelled } = makeKeeper({ receipt: 'absent', logs: landedLog, status: 0 });
    await keeper.tick();
    expect(cancelled).toHaveLength(1);
    expect(keeper.memory().pendingOrphans).toBeUndefined();
    expect(keeper.memory().pendingCancels).toBeUndefined();
  });

  it('keeps a deal that landed Active as an extra deal instead of cancelling it', async () => {
    const { keeper, cancelled } = makeKeeper({ receipt: 'absent', logs: landedLog, status: 1 });
    await keeper.tick();
    expect(cancelled).toEqual([]);
    expect(keeper.memory().pendingOrphans).toBeUndefined();
    expect(keeper.memory().extraDeals?.map((d) => d.dealId)).toEqual(['9']);
  });

  it('frees the wallet when the receipt proves the createDeal reverted', async () => {
    const { keeper, released, cancelled } = makeKeeper({ receipt: 'reverted' });
    await keeper.tick();
    expect(keeper.memory().pendingOrphans).toBeUndefined();
    expect(released).toEqual([3]);
    expect(cancelled).toEqual([]);
  });

  it('drops the watch after seven days with no receipt and no log', async () => {
    const { keeper, released } = makeKeeper({ receipt: 'absent', logs: [], since: Date.now() - 8 * 24 * 3_600_000 });
    await keeper.tick();
    expect(keeper.memory().pendingOrphans).toBeUndefined();
    expect(released).toEqual([3]);
  });
});
