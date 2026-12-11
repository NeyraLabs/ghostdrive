import { describe, expect, it } from 'vitest';
import { LedgerError, poolBudgets } from '../ledger.js';

describe('poolBudgets', () => {
  it('refuses fractional, negative or NaN shares instead of crashing or silently dropping a pool', () => {
    // Fractional shares sum to 10,000 but used to reach BigInt(3333.5) and crash with a RangeError.
    expect(() => poolBudgets(1000n, { storage: 3333.5, compute: 6666.5, retrieval: 0 })).toThrow(LedgerError);
    expect(() => poolBudgets(1000n, { storage: 3333.5, compute: 6666.5, retrieval: 0 })).toThrow(/whole basis points/);
    // A negative or NaN share used to be filtered out before the sum check, so the rest passed as 10,000.
    expect(() => poolBudgets(1000n, { storage: 9999, compute: -500, retrieval: 1 })).toThrow(/whole basis points/);
    expect(() => poolBudgets(1000n, { storage: 10_000, compute: Number.NaN, retrieval: 0 })).toThrow(/whole basis points/);
  });

  it('still splits whole shares exactly, remainder to the first pool', () => {
    expect(poolBudgets(1000n, { storage: 6300, compute: 2700, retrieval: 1000 }))
      .toEqual([['storage', 630n], ['compute', 270n], ['retrieval', 100n]]);
    expect(poolBudgets(7n, { storage: 6300, compute: 2700, retrieval: 1000 }).reduce((s, [, b]) => s + b, 0n)).toBe(7n);
    expect(() => poolBudgets(1000n, { storage: 5000, compute: 2700, retrieval: 1000 })).toThrow(/10,000/);
  });
});
