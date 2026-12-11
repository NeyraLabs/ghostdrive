import { describe, expect, it } from 'vitest';
import { StorageTree } from '@ghostdrive/protocol';
import { ProviderService } from '../provider.js';

describe('ProviderService tree cache', () => {
  it('a deal replaced mid-pass does not leave the old tree cached under its id', async () => {
    const layout = { v: 1 as const, k: 1, m: 1, stripes: [{ data: ['cidA'], sizes: [3], parity: ['cidB'] }] };
    const blocks: Record<string, Uint8Array> = { cidA: new Uint8Array([0xaa, 1, 2]), cidB: new Uint8Array([0xbb, 1, 2]) };
    const rootOf = async (cid: string): Promise<string> => `0x${(await StorageTree.build([blocks[cid]!])).commitment().root}`;
    let chainRoot = await rootOf('cidA');
    let swapped = false;
    const service = new ProviderService({
      publicClient: {
        readContract: async ({ functionName }: { functionName: string }) => (functionName === 'windowOf'
          ? [false, 0n, 0n]
          : ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222',
            '0x3333333333333333333333333333333333333333', chainRoot, 1n, 0n, 5n, 0n, 0n, 0n, 0n, 0n, 0, 1, 2]),
        getBlockNumber: async () => 10n,
      } as never,
      walletClient: { account: { address: '0x2222222222222222222222222222222222222222' } } as never,
      escrow: '0x00000000000000000000000000000000000000e5',
      local: {
        get: async (cid: string) => {
          // The replacement lands while the first pass is repairing the old deal.
          if (!swapped) { swapped = true; service.addDeal({ dealId: 1n, shard: { layout, index: 1 } }); }
          return blocks[cid];
        },
        has: async () => true, put: async () => undefined, delete: async () => undefined,
      } as never,
      network: { get: async (cid: string) => blocks[cid] } as never,
      deals: [{ dealId: 1n, shard: { layout, index: 0 } }],
    });
    const cachedRoot = (): string => `0x${(service as unknown as { trees: Map<bigint, StorageTree> }).trees.get(1n)!.commitment().root}`;
    await service.tick();
    expect(cachedRoot()).toBe(await rootOf('cidA'));
    chainRoot = await rootOf('cidB');
    await service.tick();
    expect(cachedRoot()).toBe(await rootOf('cidB')); // rebuilt, not the old deal's tree
  });
});
