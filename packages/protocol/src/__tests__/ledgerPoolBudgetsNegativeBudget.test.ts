import { describe, expect, it } from 'vitest';
import { LedgerError, poolBudgets } from '../ledger.js';

describe('poolBudgets', () => {
  it('refuses a negative budget instead of returning negative pool budgets', () => {
    const pools = { storage: 6300, compute: 2700, retrieval: 1000 };
    expect(() => poolBudgets(-1000n, pools)).toThrow(LedgerError);
    expect(() => poolBudgets(-1000n, pools)).toThrow(/budget must not be negative/);
  });

  it('still splits a non-negative budget exactly', () => {
    const pools = { storage: 6300, compute: 2700, retrieval: 1000 };
    expect(poolBudgets(1000n, pools)).toEqual([['storage', 630n], ['compute', 270n], ['retrieval', 100n]]);
    expect(poolBudgets(0n, pools)).toEqual([['storage', 0n], ['compute', 0n], ['retrieval', 0n]]);
  });
});
