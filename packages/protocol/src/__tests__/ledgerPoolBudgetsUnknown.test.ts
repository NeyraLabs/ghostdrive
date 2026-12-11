import { describe, expect, it } from 'vitest';
import { LedgerError, poolBudgets } from '../ledger.js';

describe('poolBudgets', () => {
  it('refuses an unknown pool instead of diverting budget to a pool that never pays out', () => {
    // A mistyped or stale pool name used to take its share of the budget; computeBatch
    // then matched no eligible contribution to it, so that share silently never paid.
    const pools = { storage: 5000, compute: 0, retrieval: 0, bogus: 5000 };
    expect(() => poolBudgets(1000n, pools)).toThrow(LedgerError);
    expect(() => poolBudgets(1000n, pools)).toThrow(/unknown utility pool/);
  });

  it('still splits the known pools exactly, remainder to the first pool', () => {
    expect(poolBudgets(1000n, { storage: 6300, compute: 2700, retrieval: 1000 }))
      .toEqual([['storage', 630n], ['compute', 270n], ['retrieval', 100n]]);
    expect(poolBudgets(7n, { storage: 6300, compute: 2700, retrieval: 1000 }).reduce((s, [, b]) => s + b, 0n)).toBe(7n);
  });
});
