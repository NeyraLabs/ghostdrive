import { describe, expect, it } from 'vitest';
import { accumulate, buildClaimsTree, claimLeaf, verifyClaim } from '../miningClaims.js';

const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000B2';
const C = '0x00000000000000000000000000000000000000c3';

describe('cumulative claims tree', () => {
  it('proves every account, including 1 wei, and rejects a wrong amount', () => {
    const t = buildClaimsTree(new Map([[A, 5n * 10n ** 18n], [B, 1n], [C, 123_456_789n]]));
    for (const a of [A, B, C]) expect(verifyClaim(t.root, a, t.amount(a), t.proof(a))).toBe(true);
    expect(verifyClaim(t.root, B, 2n, t.proof(B))).toBe(false);
    expect(t.total).toBe(5n * 10n ** 18n + 1n + 123_456_789n);
  });

  it('a single account is its own root; zero entitlements are left out', () => {
    const t = buildClaimsTree(new Map([[A, 7n], [B, 0n]]));
    expect(t.root).toBe(claimLeaf(A, 7n));
    expect(t.proof(A)).toEqual([]);
    expect(() => t.proof(B)).toThrow();
  });

  it('accumulates epochs without touching the previous totals', () => {
    const e1 = accumulate(new Map(), new Map([[A, 10n], [B, 1n]]));
    const e2 = accumulate(e1, new Map([[B, 4n], [C, 2n]]));
    expect([...e1]).toEqual([[A.toLowerCase(), 10n], [B.toLowerCase(), 1n]]);
    expect(e2.get(B.toLowerCase() as `0x${string}`)).toBe(5n);
    expect(() => accumulate(e1, new Map([[A, -1n]]))).toThrow();
    // a negative running total is refused, not netted against the next allocation
    expect(() => accumulate(new Map([[A, -100n]]), new Map([[A, 150n]]))).toThrow(/total must not be negative/);
    expect(() => accumulate(new Map([[A, -1n]]), new Map())).toThrow(/total must not be negative/);
  });

  it('refuses malformed addresses and duplicate accounts', () => {
    expect(() => buildClaimsTree(new Map([['0x12', 1n]]))).toThrow(/not an address/);
    expect(() => buildClaimsTree(new Map([[A, 1n], [A.toUpperCase().replace('0X', '0x'), 2n]]))).toThrow(/duplicate/);
  });
});
