import { describe, expect, it } from 'vitest';
import { dealIdOf } from '../provider.js';

describe('dealIdOf', () => {
  it('refuses an id StorageEscrow can never have issued', () => {
    for (const bad of ['0', '-3', '1.5', '0x7', 'abc', '', String(2n ** 256n)]) {
      expect(() => dealIdOf(bad)).toThrow(/deal id is a whole number/);
    }
  });
  it('canonicalises the spelling provider.json stores, so one deal is served once', () => {
    expect(dealIdOf('7')).toBe('7');
    expect(dealIdOf('007')).toBe('7');
    expect(dealIdOf(String(2n ** 256n - 1n))).toBe(String(2n ** 256n - 1n));
  });
});
