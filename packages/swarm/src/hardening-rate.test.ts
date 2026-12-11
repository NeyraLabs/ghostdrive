import { describe, expect, it } from 'vitest';
import { INBOUND_PER_SECOND, InboundRateLimiter } from './hardening.js';

describe('InboundRateLimiter with an unusable limit', () => {
  it('falls back to the default for NaN or zero instead of letting everyone through', () => {
    for (const perSecond of [Number.NaN, 0]) {
      const limiter = new InboundRateLimiter(perSecond, () => 1_000);
      const results = Array.from({ length: INBOUND_PER_SECOND + 1 }, () => limiter.hit('ip:203.0.113.7'));
      expect(results).toEqual([...Array(INBOUND_PER_SECOND).fill(false), true]);
    }
  });

  it('keeps an explicit usable limit', () => {
    const limiter = new InboundRateLimiter(2, () => 1_000);
    expect([limiter.hit('ip:x'), limiter.hit('ip:x'), limiter.hit('ip:x')]).toEqual([false, false, true]);
  });
});
