import { describe, expect, it } from 'vitest';
import { PIN_TIERS, PinError, quotePin, tierLayout, tierProviders } from '../pinning.js';
import { challengesForShard } from '../unlinkable.js';

const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

describe('pinning tiers', () => {
  it('hot keeps three full copies; cold spreads up to 10 data shards with 40% parity', () => {
    expect(tierLayout('hot', 1)).toEqual({ k: 1, m: 2 });
    expect(tierLayout('hot', 5000)).toEqual({ k: 1, m: 2 });
    expect(tierLayout('cold', 1)).toEqual({ k: 1, m: 2 });
    expect(tierLayout('cold', 4)).toEqual({ k: 4, m: 2 });
    expect(tierLayout('cold', 10)).toEqual({ k: 10, m: 4 });
    expect(tierLayout('cold', 9000)).toEqual({ k: 10, m: 4 });
  });

  it('list prices: cold is the price anchor, hot is three SSD copies of it', () => {
    expect(PIN_TIERS.cold.usdPerTiBMonth).toBe(3.69);
    expect(PIN_TIERS.hot.usdPerTiBMonth).toBeCloseTo(3 * 3.69, 10);
    expect(PIN_TIERS.local.usdPerTiBMonth).toBe(0);
  });

  it('a large file is billed at the list price (redundancy included)', () => {
    for (const tier of ['cold', 'hot'] as const) {
      const q = quotePin({ tier, bytes: 10 * TiB, blocks: 80_000, months: 1, tokenUsd: 1 });
      expect(q.billedUsdPerMonth).toBeCloseTo(q.listUsdPerMonth, 1);
      expect(q.listUsdPerMonth).toBeCloseTo(10 * PIN_TIERS[tier].usdPerTiBMonth, 6);
      expect(q.totalUsd).toBeCloseTo(q.billedUsdPerMonth, 0);
    }
  });

  it('small files pay the 1-GiB-per-shard minimum, stated in the quote', () => {
    const q = quotePin({ tier: 'cold', bytes: 1_000_000, blocks: 8, months: 12, tokenUsd: 0.01 });
    expect(q.shards).toBe(12);
    expect(q.billedGiBPerShard).toBe(1);
    expect(q.billedUsdPerMonth).toBeGreaterThan(q.listUsdPerMonth);
    expect(q.epochs).toBe(720);
    expect(q.totalTokens).toBe(q.pricePerGiBEpoch * 12n * 720n);
  });

  it('hot is challenged every 6 hours, cold twice a day', () => {
    const hot = quotePin({ tier: 'hot', bytes: GiB, blocks: 8192, months: 1, tokenUsd: 1 });
    const cold = quotePin({ tier: 'cold', bytes: GiB, blocks: 8192, months: 1, tokenUsd: 1 });
    expect(hot.epochSeconds).toBe(21_600);
    expect(hot.epochs).toBe(120);
    expect(cold.epochs).toBe(60);
    // a proof costs gas per challenge: 16 keeps a dropped 5% of a copy caught within days (docs/PINNING.md)
    expect(hot.challenges).toBe(16);
    expect(cold.challenges).toBe(16);
  });

  it('a padded shard gets challenges in proportion to its padding, at most 64', () => {
    expect(challengesForShard(16, 1000, 1000)).toBe(16);
    expect(challengesForShard(16, 600, 1024)).toBe(28);
    expect(challengesForShard(16, 256, 1024)).toBe(64);
    expect(challengesForShard(16, 100, 16_384)).toBe(64);
    expect(challengesForShard(16, 0, 64)).toBe(16);
    // the point: dropping 5% of the real data is caught as fast as on an unpadded shard
    const pass = (r: number, c: number) => (1 - 0.05 * r) ** c;
    expect(Math.abs(pass(0.5, challengesForShard(16, 512, 1024)) - pass(1, 16))).toBeLessThan(0.01);
  });

  it('local is free and opens no deals', () => {
    const q = quotePin({ tier: 'local', bytes: GiB, blocks: 10, months: 6, tokenUsd: 1 });
    expect(q.shards).toBe(0);
    expect(q.totalTokens).toBe(0n);
  });

  it('refuses nonsense', () => {
    expect(() => quotePin({ tier: 'cold', bytes: 0, blocks: 1, months: 1, tokenUsd: 1 })).toThrow(PinError);
    expect(() => quotePin({ tier: 'cold', bytes: 10, blocks: 1, months: 0, tokenUsd: 1 })).toThrow(PinError);
    expect(() => quotePin({ tier: 'hot', bytes: 10, blocks: 1, months: 1, tokenUsd: 0 })).toThrow(PinError);
    expect(() => tierLayout('cold', 0)).toThrow(PinError);
    // a mistyped tier is refused, never read as cold (layout/quote) or as anyone-may-hold-it (providers)
    expect(() => tierLayout('bogus' as never, 10)).toThrow(PinError);
    expect(() => quotePin({ tier: 'bogus' as never, bytes: 1024, blocks: 1, months: 1, tokenUsd: 1 })).toThrow(PinError);
    expect(() => tierProviders('hot ' as never, [])).toThrow(PinError);
  });

  it('hot needs three SSD providers on the pinned list', () => {
    expect(tierProviders('cold', [])).toBeNull();
    expect(() => tierProviders('hot', ['0x' + 'a'.repeat(40)])).toThrow(PinError);
    expect(tierProviders('hot', ['0x' + 'A'.repeat(40), '0x' + 'b'.repeat(40), '0x' + 'c'.repeat(40)])).toHaveLength(3);
  });
});
