import { describe, expect, it } from 'vitest';
import { ProviderService } from '../provider.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('ProviderService.start', () => {
  it('an unusable interval does not tick every millisecond', async () => {
    for (const intervalMs of [Number.NaN, Number.POSITIVE_INFINITY, -5, 0]) {
      let reads = 0;
      const service = new ProviderService({
        publicClient: {
          readContract: async () => {
            reads++;
            return ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222',
              '0x3333333333333333333333333333333333333333', `0x${'0'.repeat(64)}`, 1n, 1n, 1n, 0n, 0n, 0n, 0n, 0n, 0, 0, 2];
          },
        } as never,
        walletClient: { account: { address: '0x2222222222222222222222222222222222222222' } } as never,
        escrow: '0x00000000000000000000000000000000000000e5',
        local: {} as never, network: {} as never,
        deals: [{ dealId: 1n, cap: 'x' }],
      });
      service.start(intervalMs);
      await wait(40);
      service.stop();
      expect(reads, `interval ${intervalMs}`).toBe(0); // the default 4 s applies
    }
  });
});
