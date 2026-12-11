import { describe, expect, it } from 'vitest';
import { pinMonths } from '../pins.js';

describe('pinMonths', () => {
  it('refuses a term that is not a whole decimal number of months, naming --months', () => {
    for (const months of ['2.5', '0xC', '1e1', '0', '-1', '121', 'abc', '+12', '12.0', '']) {
      expect(() => pinMonths(months)).toThrow(/--months is a whole number of months, 1 to 120/);
    }
  });

  it('keeps a whole term, at the edges', () => {
    expect(pinMonths('1')).toBe(1);
    expect(pinMonths('12')).toBe(12);
    expect(pinMonths('120')).toBe(120);
  });
});
