import { describe, expect, it } from 'vitest';
import { isqrt } from '../ledger.js';

describe('isqrt', () => {
  it('floors small values', () => {
    expect([0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n].map(isqrt)).toEqual([0n, 1n, 1n, 1n, 2n, 3n, 4n, 4n]);
  });

  it('stays exact past the Number range instead of throwing or crawling', () => {
    const root = 2n ** 200n + 12345n;
    expect(isqrt(root * root)).toBe(root);
    expect(isqrt(root * root - 1n)).toBe(root - 1n);
    expect(isqrt(10n ** 400n)).toBe(10n ** 200n);
  });
});
