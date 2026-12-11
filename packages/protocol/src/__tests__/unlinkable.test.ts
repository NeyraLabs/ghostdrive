import { describe, expect, it } from 'vitest';
import {
  DEAL_SPREAD, SEGMENT_BUCKETS, TOKEN_DENOMINATIONS, bucketMonths, bucketSegments, dealWalletPath, delayIn, isDenomination, paddingBytes, topUpsFor,
} from '../unlinkable.js';
import { SEGMENT_SIZE } from '../storageProof.js';

describe('unlinkable pins: buckets', () => {
  it('pads a segment count up to the next bucket, then doubles past 256 MiB', () => {
    expect(bucketSegments(1)).toBe(64);
    expect(bucketSegments(64)).toBe(64);
    expect(bucketSegments(65)).toBe(1024);
    expect(bucketSegments(16_385)).toBe(262_144);
    expect(bucketSegments(262_145)).toBe(524_288);
    expect(bucketSegments(1_000_000)).toBe(1_048_576);
    for (const b of SEGMENT_BUCKETS) expect(bucketSegments(b)).toBe(b);
    expect(() => bucketSegments(0)).toThrow(RangeError);
  });

  it('padding is the zero bytes between the real segments and the bucket', () => {
    expect(paddingBytes(64)).toBe(0);
    expect(paddingBytes(10)).toBe(54 * SEGMENT_SIZE);
    expect(paddingBytes(1000) / SEGMENT_SIZE + 1000).toBe(1024);
  });

  it('rounds a term up to 1, 3, 6 or 12 months, and whole years beyond', () => {
    expect([0.5, 1, 2, 3, 4, 6, 7, 12, 13, 25].map(bucketMonths)).toEqual([1, 1, 3, 3, 6, 6, 12, 12, 24, 36]);
    expect(() => bucketMonths(0)).toThrow(RangeError);
  });

  it('overhead stays bounded: at most the 64 KiB floor for tiny shards, under 16× between buckets, under 2× past 256 MiB', () => {
    expect(bucketSegments(1) * SEGMENT_SIZE).toBe(64 * 1024);
    for (const n of [65, 1023, 1025, 16_383, 16_385, 262_143]) expect(bucketSegments(n) / n).toBeLessThan(16);
    for (const n of [262_145, 400_000, 900_000]) expect(bucketSegments(n) / n).toBeLessThan(2);
  });
});

describe('unlinkable pins: fixed top-ups', () => {
  it('covers a need with one denomination when it can, else with the largest repeated', () => {
    const unit = 10n ** 6n;
    expect(topUpsFor(1n, 6)).toEqual([unit]);
    expect(topUpsFor(unit, 6)).toEqual([unit]);
    expect(topUpsFor(unit + 1n, 6)).toEqual([10n * unit]);
    expect(topUpsFor(2500n * unit, 6)).toEqual([1000n * unit, 1000n * unit, 1000n * unit]);
    expect(topUpsFor(0n, 6)).toEqual([]);
  });

  it('every top-up is one of the denominations, for any need and decimals', () => {
    for (const decimals of [0, 6, 18]) {
      for (const need of [1n, 7n, 10n ** BigInt(decimals) * 37n, 10n ** BigInt(decimals) * 4321n]) {
        const ups = topUpsFor(need, decimals);
        expect(ups.reduce((n, a) => n + a, 0n) >= need).toBe(true);
        for (const a of ups) expect(isDenomination(a, decimals)).toBe(true);
      }
    }
    expect(isDenomination(5n * 10n ** 6n, 6)).toBe(false);
    expect(TOKEN_DENOMINATIONS).toEqual([1, 10, 100, 1000]);
  });
});

describe('unlinkable pins: wallets and spread', () => {
  it('deal wallet paths are hardened and distinct', () => {
    expect(dealWalletPath(0)).toBe("m/369'/1'/0'");
    expect(dealWalletPath(41)).toBe("m/369'/1'/41'");
    expect(new Set([0, 1, 2, 3].map(dealWalletPath)).size).toBe(4);
    expect(() => dealWalletPath(-1)).toThrow(RangeError);
    expect(() => dealWalletPath(2 ** 31)).toThrow(RangeError);
  });

  it('delays fall inside their window: deals of one pin open 10 to 120 minutes apart', () => {
    expect(delayIn(DEAL_SPREAD, () => 0)).toBe(10 * 60_000);
    expect(delayIn(DEAL_SPREAD, () => 1)).toBe(120 * 60_000);
    for (let i = 0; i < 200; i++) {
      const d = delayIn(DEAL_SPREAD, Math.random);
      expect(d).toBeGreaterThanOrEqual(DEAL_SPREAD.minMs);
      expect(d).toBeLessThanOrEqual(DEAL_SPREAD.maxMs);
    }
    expect(() => delayIn({ minMs: 5, maxMs: 1 }, Math.random)).toThrow(RangeError);
  });

  it('refuses a window or a draw that cannot land inside the spread', () => {
    expect(() => delayIn({ minMs: Number.NaN, maxMs: 1000 }, () => 0.5)).toThrow(RangeError);
    expect(() => delayIn({ minMs: 100, maxMs: Number.POSITIVE_INFINITY }, () => 0.5)).toThrow(RangeError);
    expect(() => delayIn({ minMs: -1, maxMs: 100 }, () => 0)).toThrow(RangeError);
    expect(() => delayIn(DEAL_SPREAD, () => Number.NaN)).toThrow(RangeError);
    expect(() => delayIn(DEAL_SPREAD, () => -0.1)).toThrow(RangeError);
    expect(() => delayIn(DEAL_SPREAD, () => 1.1)).toThrow(RangeError);
  });
});
