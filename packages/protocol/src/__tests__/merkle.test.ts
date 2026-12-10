import { describe, expect, it } from 'vitest';
import { merkleRoot } from '../merkle.js';

const zero = '00'.repeat(32);
const other = '11'.repeat(32);
const ff = 'ff'.repeat(32);
const aa = 'aa'.repeat(32);

describe('merkle root', () => {
  it('roots canonical leaves order-free, and the empty set to a hash', async () => {
    expect(await merkleRoot([other, zero])).toBe(await merkleRoot([zero, other]));
    expect(await merkleRoot([aa])).toBe(aa);
    expect(await merkleRoot([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses leaves that are not 32-byte lowercase hex instead of respelling them', async () => {
    // '0z' parsed as the zero byte, so this leaf used to collide with the all-zero commitment
    await expect(merkleRoot(['0z'.repeat(32), other])).rejects.toThrow(/32-byte lowercase hex/);
    // an uppercase respelling sorted elsewhere and rooted the same set differently
    await expect(merkleRoot([ff.toUpperCase(), aa])).rejects.toThrow(/32-byte lowercase hex/);
    await expect(merkleRoot(['abcd', other])).rejects.toThrow(/32-byte lowercase hex/);
    await expect(merkleRoot(['not-a-commitment'])).rejects.toThrow(/32-byte lowercase hex/);
  });
});
