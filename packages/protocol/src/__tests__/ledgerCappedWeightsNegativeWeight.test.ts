import { describe, expect, it } from 'vitest';
import { cappedWeights, LedgerError } from '../ledger.js';

describe('cappedWeights', () => {
  it('refuses a negative weight instead of passing it to the split', () => {
    // With the cap off the negative weight was returned as-is, and splitBudget then
    // turned [10, -5] over 1,000 into [2,000, -1,000]: a negative allocation.
    expect(() => cappedWeights(1000n, [10n, -5n], ['a', 'b'], 0)).toThrow(LedgerError);
    expect(() => cappedWeights(1000n, [10n, -5n], ['a', 'b'], 0)).toThrow(/weights must not be negative/);
    // With the cap on it was silently treated as zero instead of refused.
    expect(() => cappedWeights(1000n, [10n, -5n], ['a', 'b'], 5000)).toThrow(/weights must not be negative/);
  });

  it('still passes ordinary and zero weights through', () => {
    expect(cappedWeights(1000n, [10n, 5n], ['a', 'b'], 0)).toEqual({ budget: 1000n, weights: [10n, 5n] });
    expect(cappedWeights(1000n, [10n, 0n], ['a', 'b'], 5000).weights[1]).toBe(0n);
  });
});
