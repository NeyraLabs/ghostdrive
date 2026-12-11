import { describe, expect, it } from 'vitest';
import { storeTerms } from '../owner.js';

describe('storeTerms', () => {
  it('refuses a term StorageEscrow cannot take, naming the flag', () => {
    for (const epochs of ['0', '-90', '1.5', '0x10', '', String(2n ** 64n)]) {
      expect(() => storeTerms(epochs, '43200', '100', '0')).toThrow(/--epochs is a whole number/);
    }
    for (const epochBlocks of ['0', '-43200', '1.5', 'abc', String(2n ** 64n)]) {
      expect(() => storeTerms('90', epochBlocks, '100', '0')).toThrow(/--epoch-blocks is a whole number/);
    }
    for (const price of ['-1', '1.5', '0x10', '', String(2n ** 128n)]) {
      expect(() => storeTerms('90', '43200', price, '0')).toThrow(/--price is a whole number/);
    }
    for (const stake of ['-5', '1.5', '0x10', String(2n ** 128n)]) {
      expect(() => storeTerms('90', '43200', '100', stake)).toThrow(/--stake is a whole number/);
    }
  });
  it('keeps terms the escrow takes, at the edges', () => {
    expect(storeTerms('1', '1', '0', '0')).toEqual({ epochs: 1n, epochBlocks: 1n, pricePerGiBEpoch: 0n, stake: 0n });
    expect(storeTerms(String(2n ** 64n - 1n), String(2n ** 64n - 1n), String(2n ** 128n - 1n), String(2n ** 128n - 1n)))
      .toEqual({ epochs: 2n ** 64n - 1n, epochBlocks: 2n ** 64n - 1n, pricePerGiBEpoch: 2n ** 128n - 1n, stake: 2n ** 128n - 1n });
  });
});
