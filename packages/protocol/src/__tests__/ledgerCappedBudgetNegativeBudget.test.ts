import { describe, expect, it } from 'vitest';
import { cappedBudget, LedgerError } from '../ledger.js';

describe('cappedBudget', () => {
  it('refuses a negative budget instead of returning it when the cap is off', () => {
    // splitBudget already refuses a negative budget; cappedBudget returned it as-is
    // on the cap-off, empty-weights and all-zero-weights paths, and 0 on the capped path.
    expect(() => cappedBudget(-1000n, [1n, 1n], 0)).toThrow(LedgerError);
    expect(() => cappedBudget(-1000n, [1n, 1n], 0)).toThrow(/budget must not be negative/);
    expect(() => cappedBudget(-1000n, [], 5000)).toThrow(/budget must not be negative/);
    expect(() => cappedBudget(-1000n, [0n], 5000)).toThrow(/budget must not be negative/);
    expect(() => cappedBudget(-1000n, [1n, 1n], 5000)).toThrow(/budget must not be negative/);
  });

  it('still caps ordinary budgets, and a zero budget stays zero', () => {
    expect(cappedBudget(10_000n, [10n, 10n], 5000)).toBe(9998n);
    expect(cappedBudget(0n, [1n, 1n], 5000)).toBe(0n);
  });
});
