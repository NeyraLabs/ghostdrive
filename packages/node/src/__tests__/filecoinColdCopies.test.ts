import { describe, expect, it } from 'vitest';
import { choosePair } from '../filecoinCold.js';

const p = (id: number, url: string) => ({ id: BigInt(id), name: `p${id}`, serviceURL: url, maxPieceSize: 1n << 30n });
const all = [p(1, 'https://a.one.io'), p(2, 'https://b.two.io'), p(3, 'https://c.three.io'), p(4, 'https://d.four.io')];

describe('choosing Filecoin providers', () => {
  it('refuses a copy count it cannot honour instead of choosing every operator', () => {
    for (const copies of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => choosePair(all, [], 1 << 20, copies)).toThrow(/copies must be a positive whole number/);
    }
    expect(choosePair(all, [], 1 << 20, 1)).toEqual([1n]);
    expect(choosePair(all, [], 1 << 20, 2)).toEqual([1n, 2n]);
  });

  it('refuses a piece size that is not a whole number of bytes', () => {
    for (const size of [-1, 1.5, Number.NaN]) {
      expect(() => choosePair(all, [], size)).toThrow(/piece size must be a non-negative whole number/);
    }
    expect(choosePair(all, [], 0)).toEqual([1n, 2n]);
  });
});
