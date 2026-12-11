import { describe, expect, it } from 'vitest';
import { LedgerError, RewardLedger, verifyBatch } from '../ledger.js';

describe('verifyBatch', () => {
  it('accepts an honest empty batch (budget 0, no allocations)', async () => {
    const empty = await new RewardLedger().computeBatch(1, 100n, 0, 1000);
    expect(empty.budget).toBe(0n);
    expect(empty.allocations).toEqual([]);
    await expect(verifyBatch(empty, new Map())).resolves.toBeUndefined();
  });

  it('rejects an empty batch that claims a non-zero budget', async () => {
    const empty = await new RewardLedger().computeBatch(1, 100n, 0, 1000);
    await expect(verifyBatch({ ...empty, budget: 100n }, new Map()))
      .rejects.toThrow(new LedgerError('budget is not conserved'));
  });
});
