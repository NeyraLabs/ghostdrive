import { describe, expect, it } from 'vitest';
import { DealIntake } from '../offers.js';

const ESCROW = '0x00000000000000000000000000000000000000e5';
const provider = '0x00000000000000000000000000000000000000aa';
// owner, provider, token, root, segmentCount, epochs, epochBlocks, startBlock, price, stake, settled, proven, misses, status, challenges
const deal = [ESCROW, provider, ESCROW, `0x${'11'.repeat(32)}`, 10n, 4n, 300n, 0n, 10n ** 24n, 0n, 0n, 0n, 0, 0, 8] as const;
const offer = JSON.stringify({ v: 1, escrow: ESCROW, dealId: '7', cap: 'drive3:x' });

function intake(prepare: () => Promise<unknown>, deleted: string[]) {
  return new DealIntake({
    node: {} as never,
    service: {
      dealIds: [],
      local: { has: async () => false, delete: async (cid: string) => { deleted.push(cid); } },
      prepare,
    } as never,
    publicClient: { readContract: async ({ functionName }: { functionName: string }) => (functionName === 'BLOCK_SECONDS' ? 2n : deal) } as never,
    walletClient: { account: { address: provider } } as never,
    escrow: ESCROW,
    acceptedTokens: [ESCROW],
  });
}

describe('a refused cap deal', () => {
  it('drops the blocks its fetch brought in when the root does not match', async () => {
    const deleted: string[] = [];
    const r = await intake(
      async () => ({ root: '22'.repeat(32), segmentCount: 10, bytes: 3, fetched: ['manifest', 'list', 'chunk'] }),
      deleted,
    ).consider(offer);
    expect(r.accepted).toBe(false);
    expect(deleted.sort()).toEqual(['chunk', 'list', 'manifest']);
  });

  it('drops the blocks fetched before a fetch failure part-way', async () => {
    const deleted: string[] = [];
    const r = await intake(
      async () => { throw Object.assign(new Error('peer unreachable'), { fetched: ['manifest', 'chunk'] }); },
      deleted,
    ).consider(offer);
    expect(r.accepted).toBe(false);
    expect(r.retryAfterMs).toBeDefined();
    expect(deleted.sort()).toEqual(['chunk', 'manifest']);
  });
});
