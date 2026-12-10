import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Identity, repairBudgetId, repairRootsHash, signRepairTicket, type RepairTicketBody } from '@ghostdrive/protocol';
import { RepairWatcher, writeTickets } from '../repair.js';

const OWNER = '0x' + '4'.repeat(40);
const ME = '0x' + 'a'.repeat(40);
const PROVIDER = '0x' + 'b'.repeat(40);
const TOKEN = '0x' + '5'.repeat(40);

/** A signed ticket for one pin; `dealBase` is the first shard's deal id (a refresh moves every deal). */
async function ticket(dealBase: number, issuedAt: number) {
  const shards = [0, 1, 2].map((index) => ({
    index, root: '11'.repeat(32), segmentCount: 4, dealId: String(dealBase + index),
    provider: PROVIDER, endpoint: '/ip4/127.0.0.1/tcp/4001',
  }));
  const body = {
    v: 1, chainId: 84532, escrow: '0x' + '1'.repeat(40), registry: '0x' + '2'.repeat(40), vault: '0x' + '3'.repeat(40),
    budgetId: repairBudgetId(OWNER, '00112233aabbccdd'), owner: OWNER, setId: '00112233aabbccdd', name: 'test pin',
    layout: { v: 1, k: 1, m: 2, stripes: [{ data: ['bafy'], sizes: [10], parity: ['bafp1', 'bafp2'] }] },
    shards,
    terms: { epochs: '4', epochBlocks: '300', pricePerGiBEpoch: '1', stake: '0', challenges: 2, token: TOKEN },
    delegates: [ME], expiresAt: Math.floor(Date.now() / 1000) + 86_400, graceMs: 60_000, issuedAt,
    rootsHash: await repairRootsHash(shards),
  } as unknown as RepairTicketBody;
  return signRepairTicket(await Identity.fromSeed(new Uint8Array(32).fill(7)), body);
}

describe('RepairWatcher: a refreshed ticket replaces the running keeper', () => {
  it('the delegate stops watching the old deals once the owner reissues the ticket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-repair-watcher-'));
    const issuedAt = Date.now();
    const first = await ticket(1, issuedAt);
    const rootsHash = first.body.rootsHash;
    // The budget matches the ticket and is not exited; every deal is Active and fully settled.
    const deal = [OWNER, PROVIDER, TOKEN, `0x${'11'.repeat(32)}`, 4n, 4n, 300n, 0n, 1n, 0n, 4n, 0n, 0, 1, 2] as const;
    const logs: string[] = [];
    const watcher = new RepairWatcher({
      repoPath: dir,
      publicClient: {
        readContract: async ({ functionName }: { functionName: string }) => (functionName === 'budgets'
          ? [OWNER, TOKEN, `0x${rootsHash}`, BigInt(first.body.expiresAt), 4n, 1n, 100n, false, false]
          : deal),
        waitForTransactionReceipt: async () => ({ status: 'success' }),
      },
      walletClient: { account: { address: ME }, chain: undefined },
      node: {}, network: {}, log: (line: string) => logs.push(line),
    } as never);
    const keeperOf = () => [...(watcher as unknown as { keepers: Map<string, unknown> }).keepers.values()][0];
    const dealIdsOf = (k: unknown) => (k as { opts: { sets: { deals: { dealId: bigint }[] }[] } })
      .opts.sets[0]!.deals.map((d) => String(d.dealId));
    try {
      await writeTickets(dir, [{ ticket: first, current: {} }]);
      await watcher.refresh();
      const before = keeperOf();
      expect(dealIdsOf(before)).toEqual(['1', '2', '3']);

      // The owner replaced the shards itself and reissued the ticket (refreshTicket): same budget, newer deals.
      await writeTickets(dir, [{ ticket: await ticket(11, issuedAt + 60_000), current: {} }]);
      await watcher.refresh();
      const after = keeperOf();
      expect(watcher.count).toBe(1);
      expect(after).not.toBe(before);
      expect(dealIdsOf(after)).toEqual(['11', '12', '13']);

      // The same ticket again: no churn, the keeper keeps running.
      await watcher.refresh();
      expect(keeperOf()).toBe(after);
      expect(logs).toEqual([]);
    } finally {
      watcher.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
