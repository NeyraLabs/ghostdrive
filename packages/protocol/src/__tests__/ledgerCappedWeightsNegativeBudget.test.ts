import { describe, expect, it } from 'vitest';
import { cappedWeights, LedgerError } from '../ledger.js';

describe('cappedWeights', () => {
  it('refuses a negative budget instead of returning it when the cap is off', () => {
    // With the cap off the negative budget was returned as-is for the split to trip over;
    // with the cap on it silently became a zero budget with zero weights.
    expect(() => cappedWeights(-1000n, [1n, 1n], ['a', 'b'], 0)).toThrow(LedgerError);
    expect(() => cappedWeights(-1000n, [1n, 1n], ['a', 'b'], 0)).toThrow(/budget must not be negative/);
    expect(() => cappedWeights(-1000n, [1n, 1n], ['a', 'b'], 5000)).toThrow(/budget must not be negative/);
  });

  it('still handles a zero and an ordinary budget', () => {
    expect(cappedWeights(0n, [1n], ['a'], 5000)).toEqual({ budget: 0n, weights: [0n] });
    expect(cappedWeights(1000n, [10n, 5n], ['a', 'b'], 0)).toEqual({ budget: 1000n, weights: [10n, 5n] });
  });
});
