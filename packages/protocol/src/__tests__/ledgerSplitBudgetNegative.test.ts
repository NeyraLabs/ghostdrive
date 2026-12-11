import { describe, expect, it } from 'vitest';
import { LedgerError, splitBudget } from '../ledger.js';

describe('splitBudget', () => {
  it('refuses a negative weight instead of returning a negative allocation', () => {
    expect(() => splitBudget(100n, [10n, -5n])).toThrow(LedgerError);
    expect(() => splitBudget(100n, [10n, -5n])).toThrow(/weights must not be negative/);
    // A zero total must not mask the negative weight either.
    expect(() => splitBudget(100n, [-5n, 5n])).toThrow(/weights must not be negative/);
  });

  it('still splits ordinary weights exactly', () => {
    expect(splitBudget(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(splitBudget(100n, [0n, 0n])).toEqual([0n, 0n]);
  });
});
