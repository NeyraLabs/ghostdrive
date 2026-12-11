import { describe, expect, it } from 'vitest';
import { cappedBudget, LedgerError } from '../ledger.js';

describe('cappedBudget', () => {
  it('refuses a negative weight instead of returning a negative capped budget', () => {
    // The negative weight shrinks the total below the max, so the limit went negative.
    expect(() => cappedBudget(10_000n, [10n, -20n], 5000)).toThrow(LedgerError);
    expect(() => cappedBudget(10_000n, [10n, -20n], 5000)).toThrow(/weights must not be negative/);
    // An all-negative set used to slip past the max check and return the full budget.
    expect(() => cappedBudget(10_000n, [-5n], 5000)).toThrow(/weights must not be negative/);
    // The cap being off must not mask it either.
    expect(() => cappedBudget(10_000n, [10n, -20n], 0)).toThrow(/weights must not be negative/);
  });

  it('still caps ordinary weights', () => {
    expect(cappedBudget(10_000n, [1n, 1n], 10_000)).toBe(10_000n);
    expect(cappedBudget(10_000n, [10n, 10n], 5000)).toBe(9998n);
    expect(cappedBudget(10_000n, [], 5000)).toBe(10_000n);
  });
});
