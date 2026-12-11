import { describe, expect, it } from 'vitest';
import { LedgerError, poolBudgets, type UtilityPool } from '../ledger.js';

describe('poolBudgets', () => {
  it('refuses a missing pool instead of reallocating its share to the rest', () => {
    // The type names all three pools, but a table read from JSON can omit one; as long as
    // the rest summed to 10,000 the omitted pool silently lost its whole share.
    const missing = { storage: 6300, compute: 3700 } as unknown as Record<UtilityPool, number>;
    expect(() => poolBudgets(1000n, missing)).toThrow(LedgerError);
    expect(() => poolBudgets(1000n, missing)).toThrow(/name every pool/);
    const onlyStorage = { storage: 10_000 } as unknown as Record<UtilityPool, number>;
    expect(() => poolBudgets(1000n, onlyStorage)).toThrow(/name every pool/);
    const undefinedPool = { storage: 10_000, compute: undefined, retrieval: 0 } as unknown as Record<UtilityPool, number>;
    expect(() => poolBudgets(1000n, undefinedPool)).toThrow(/name every pool/);
  });

  it('still splits a complete table, including an explicit zero share', () => {
    expect(poolBudgets(1000n, { storage: 6300, compute: 2700, retrieval: 1000 }))
      .toEqual([['storage', 630n], ['compute', 270n], ['retrieval', 100n]]);
    // Naming a pool with 0 bps is how a pool is turned off on purpose.
    expect(poolBudgets(1000n, { storage: 6300, compute: 3700, retrieval: 0 }))
      .toEqual([['storage', 630n], ['compute', 370n]]);
  });
});
