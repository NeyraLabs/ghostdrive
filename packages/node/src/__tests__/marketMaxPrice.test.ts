import { describe, expect, it } from 'vitest';
import { marketMaxPrice } from '../market.js';

describe('marketMaxPrice', () => {
  it('refuses a negative, fractional, hex or empty cap instead of reading it as another cap', () => {
    for (const v of ['-1', '1.5', '0x10', '', ' 10', '+10', '1e3']) {
      expect(() => marketMaxPrice(v)).toThrow(/--max-price is a whole number/);
    }
  });
  it('keeps a decimal cap, canonicalised', () => {
    expect(marketMaxPrice('0')).toBe(0n);
    expect(marketMaxPrice('007')).toBe(7n);
    expect(marketMaxPrice('100000000000000000000')).toBe(100000000000000000000n);
  });
});
