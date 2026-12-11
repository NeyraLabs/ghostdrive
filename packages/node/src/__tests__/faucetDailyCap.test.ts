import { describe, expect, it } from 'vitest';
import { faucetDailyCap } from '../faucet.js';

describe('faucetDailyCap', () => {
  it('refuses a cap that is not decimal text the config can save, naming --daily-cap', () => {
    for (const cap of ['0x369', '1e3', '100001', '0', '-5', '36.9', '+369', '']) {
      expect(() => faucetDailyCap(cap)).toThrow(/--daily-cap is a whole number of claims, 1 to 100000/);
    }
  });

  it('keeps a decimal cap, at the edges', () => {
    expect(faucetDailyCap('369')).toBe(369);
    expect(faucetDailyCap('1')).toBe(1);
    expect(faucetDailyCap('100000')).toBe(100000);
  });
});
