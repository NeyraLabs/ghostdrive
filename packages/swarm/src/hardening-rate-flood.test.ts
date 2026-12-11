import { describe, expect, it } from 'vitest';
import { InboundRateLimiter } from './hardening.js';

describe('InboundRateLimiter under a flood of fresh keys', () => {
  it('bounds its map instead of growing (and rescanning) without limit', () => {
    let now = 1_000;
    const limiter = new InboundRateLimiter(5, () => now);
    // Relayed connections are counted per remote peer, and peer ids are cheap to mint:
    // 4096 distinct keys inside one second fill the map.
    for (let i = 0; i < 4096; i++) expect(limiter.hit(`peer:${i}`)).toBe(false);
    // A fresh key past the bound is refused rather than remembered: the map used to keep
    // every key and rescan all of them on every hit, so the flood cost quadratic CPU.
    expect(limiter.hit('peer:fresh')).toBe(true);
    expect(limiter.refused).toBe(1);
    // A key already counted keeps its count and is still allowed under its limit.
    expect(limiter.hit('peer:0')).toBe(false);
    // Once the window passes, expired entries are dropped and new keys are admitted again.
    now = 2_001;
    expect(limiter.hit('peer:fresh')).toBe(false);
  });
});
