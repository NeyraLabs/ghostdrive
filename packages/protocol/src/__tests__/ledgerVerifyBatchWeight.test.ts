import { describe, expect, it } from 'vitest';
import { verifyBatch, type RewardBatch } from '../ledger.js';
import { merkleRoot } from '../merkle.js';

const AA = 'aa'.repeat(32);
const BB = 'bb'.repeat(32);
const weights = new Map([[AA, 3n], [BB, 1n]]);

async function batch(weightA: bigint, weightB: bigint): Promise<RewardBatch> {
  return {
    epoch: 1, budget: 100n, requested: 100n, sumAllocations: 100n,
    eligibleRoot: await merkleRoot([AA, BB]), policyHash: 'test', challengeEnd: 0,
    allocations: [
      { commitment: AA, amount: 75n, weight: weightA },
      { commitment: BB, amount: 25n, weight: weightB },
    ],
    status: 'provisional',
  };
}

describe('verifyBatch', () => {
  it('rejects an allocation weight that differs from the weights the split used', async () => {
    // Amounts recompute correctly from `weights`, but the recorded weights are forged:
    // batchWeights would hand the forged values to the reward proof and the cap check.
    await expect(verifyBatch(await batch(999_999n, 1n), weights)).rejects.toThrow(/allocation weight/);
    await expect(verifyBatch(await batch(3n, -5n), weights)).rejects.toThrow(/allocation weight/);
  });

  it('still accepts a batch whose recorded weights match the split', async () => {
    await expect(verifyBatch(await batch(3n, 1n), weights)).resolves.toBeUndefined();
  });
});
