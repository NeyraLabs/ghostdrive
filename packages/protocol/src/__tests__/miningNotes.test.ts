import { describe, expect, it } from 'vitest';
import { claimPublicKey, parseStealthPayout, stealthPayout } from '../miningNotes.js';

const G = '0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' as const;

describe('stealth payout strings', () => {
  it('round-trips a compressed claim key, as bytes or hex', () => {
    const pub = claimPublicKey(new Uint8Array(32).fill(7));
    expect(parseStealthPayout(stealthPayout(pub))).toEqual(pub);
    expect(stealthPayout(G)).toBe(`stealth:${G}`);
    expect(parseStealthPayout(stealthPayout(G))).toHaveLength(33);
  });

  it('refuses a key parseStealthPayout would not read back, instead of storing an unusable payout', () => {
    expect(() => stealthPayout(new Uint8Array(3))).toThrow(/33-byte/);
    expect(() => stealthPayout(new Uint8Array(65))).toThrow(/33-byte/); // uncompressed form
    expect(() => stealthPayout(`${G}f` as typeof G)).toThrow(/33-byte/); // trailing nibble must not be dropped
    expect(() => stealthPayout(`0x02${'zz'.repeat(32)}` as typeof G)).toThrow(/33-byte/); // non-hex must not become zeros
    // 33 bytes with the right prefix but an x coordinate no curve point has.
    expect(() => stealthPayout(new Uint8Array(33).fill(0xff))).toThrow();
  });
});
