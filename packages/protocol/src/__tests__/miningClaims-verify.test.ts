import { describe, expect, it } from 'vitest';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { claimLeaf, noteLeaf, verifyClaim, verifyNoteClaim, type Hex32 } from '../miningClaims.js';

const A = '0x1111111111111111111111111111111111111111';
const bytes = (h: string): Uint8Array => Uint8Array.from((h.slice(2).match(/../g) ?? []).map((x) => parseInt(x, 16)));
const rootOf = (leaf: Hex32, sibling: Hex32): Hex32 => {
  const [x, y] = leaf < sibling ? [leaf, sibling] : [sibling, leaf];
  const buf = new Uint8Array(64);
  buf.set(bytes(x), 0); buf.set(bytes(y), 32);
  return `0x${Array.from(keccak_256(buf), (b) => b.toString(16).padStart(2, '0')).join('')}`;
};

describe('claims proof verification', () => {
  it('refuses a truncated or extended spelling of a proof element', () => {
    const zero = `0x${'00'.repeat(32)}` as Hex32;
    const root = rootOf(claimLeaf(A, 100n), zero);
    expect(verifyClaim(root, A, 100n, [zero])).toBe(true);
    // pair() zero-pads a short element and truncates a long one, so these used to verify as the same proof
    expect(verifyClaim(root, A, 100n, [`0x${'00'.repeat(31)}` as Hex32])).toBe(false);
    expect(verifyClaim(root, A, 100n, [`0x${'00'.repeat(33)}` as Hex32])).toBe(false);
    expect(verifyClaim(root.toUpperCase().replace('0X', '0x') as Hex32, A, 100n, [zero])).toBe(false);
    expect(verifyClaim(root, A, -1n, [zero])).toBe(false);
  });

  it('refuses a respelled note proof the same way', () => {
    const note = { noteAddress: A, epoch: 1, amount: 5n } as never;
    const zero = `0x${'00'.repeat(32)}` as Hex32;
    const root = rootOf(noteLeaf(A, 1, 5n), zero);
    expect(verifyNoteClaim(root, note, [zero])).toBe(true);
    expect(verifyNoteClaim(root, note, [`0x${'00'.repeat(31)}` as Hex32])).toBe(false);
  });
});
