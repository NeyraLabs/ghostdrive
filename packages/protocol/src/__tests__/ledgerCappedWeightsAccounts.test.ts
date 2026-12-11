import { describe, expect, it } from 'vitest';
import { LedgerError, cappedWeights } from '../ledger.js';

describe('cappedWeights', () => {
  it('checks one account per weight even when the cap is off', () => {
    // The no-cap path used to return before the accounts check, so a mismatched split was
    // accepted with capBps 0 and refused only once a cap was turned on.
    expect(() => cappedWeights(100n, [1n, 1n], ['a'], 0)).toThrow(LedgerError);
    expect(() => cappedWeights(100n, [1n, 1n], ['a'], 0)).toThrow(/one account per weight/);
    expect(() => cappedWeights(100n, [1n], ['a', 'b'], -1)).toThrow(/one account per weight/);
    expect(() => cappedWeights(100n, [1n, 1n], ['a'], 5000)).toThrow(/one account per weight/);
  });

  it('still returns the uncapped split when accounts line up', () => {
    expect(cappedWeights(100n, [3n, 1n], ['a', 'b'], 0)).toEqual({ budget: 100n, weights: [3n, 1n] });
  });
});
