import { describe, expect, it } from 'vitest';
import { repairOnTerms } from '../repair.js';

const NOW = 1_800_000_000_000; // fixed ms; nowSec = 1_800_000_000

describe('repairOnTerms', () => {
  it('refuses a budget the vault cannot hold, naming --budget', () => {
    for (const budget of ['0', '-5', '1.5', '0x10', '', ' 10', '+10', String(2n ** 128n)]) {
      expect(() => repairOnTerms({ budget }, NOW)).toThrow(/--budget is a whole number/);
    }
  });

  it('refuses days that leave the budget already expired, naming --days', () => {
    for (const days of ['0', '-1', '0x10', 'abc', '', '0.000001', '9'.repeat(400), '1000000000000000']) {
      expect(() => repairOnTerms({ days }, NOW)).toThrow(/--days/);
    }
  });

  it('refuses a negative or non-decimal grace, naming --grace-hours', () => {
    for (const graceHours of ['-2', '0x2', 'abc', '', '9'.repeat(400)]) {
      expect(() => repairOnTerms({ graceHours }, NOW)).toThrow(/--grace-hours/);
    }
  });

  it('keeps usable terms, fractional days and grace included', () => {
    expect(repairOnTerms({}, NOW)).toEqual({});
    expect(repairOnTerms({ budget: '007', days: '1.5', graceHours: '0.5' }, NOW))
      .toEqual({ amount: 7n, expiresAt: 1_800_000_000 + 129_600, graceMs: 1_800_000 });
    expect(repairOnTerms({ graceHours: '0' }, NOW)).toEqual({ graceMs: 0 });
    expect(repairOnTerms({ budget: String(2n ** 128n - 1n) }, NOW).amount).toBe(2n ** 128n - 1n);
  });
});
