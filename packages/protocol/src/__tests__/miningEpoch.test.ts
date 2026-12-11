import { describe, expect, it } from 'vitest';
import type { RewardLedger } from '../ledger.js';
import { MiningEpochError, runMiningEpoch, type EpochInput, type VaultState } from '../miningEpoch.js';

const A = '0x' + 'a'.repeat(40);
// a table whose first day unlocks 1000 wei; the stub batch allocates 100 of it to A
const table = Array.from({ length: 371 }, (_, y) => (y === 0 ? 0n : y === 369 ? 730_000n : 365_000n));
const ledger = {
  operators: new Set(['operator']),
  markPaid: () => undefined,
  payoutOf: () => A,
  computeBatch: async () => ({
    epoch: 1, budget: 100n, requested: 1000n, sumAllocations: 100n,
    eligibleRoot: '', policyHash: '', challengeEnd: 0, status: 'provisional' as const,
    allocations: [{ commitment: 'c1', amount: 100n, weight: 1n }],
  }),
} as unknown as RewardLedger;

const input = (debts: VaultState['debts']): EpochInput => ({
  table, ledger, payoutOf: () => A, now: 0, challengeMs: 0,
  state: { vault: 'utility', day: 0, carry: '0', totals: {}, paid: [], debts },
});

describe('mining epoch debts', () => {
  it('refuses a negative stored debt instead of inflating the allocation', async () => {
    await expect(runMiningEpoch(input({ [A]: '-50' }))).rejects.toThrow(MiningEpochError);
  });

  it('sums a debt respelled in another case instead of dropping one', async () => {
    const r = await runMiningEpoch(input({ [A]: '30', ['0x' + 'A'.repeat(40)]: '20' }));
    expect(r.next.totals[A]).toBe('50');
    expect(r.next.debts).toBeUndefined();
  });
});
