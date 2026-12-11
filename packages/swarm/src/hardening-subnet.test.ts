import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_PER_SUBNET, SubnetLimiter } from './hardening.js';

const conns = (addrs: string[]) => ({ getConnections: () => addrs.map((a) => ({ remoteAddr: a })) }) as never;

describe('SubnetLimiter with an unusable cap', () => {
  it('falls back to the default instead of refusing every public connection', () => {
    // NaN compared false against every count, so even the first connection from a subnet was
    // refused; zero or less refused them all, and Infinity capped nothing.
    for (const bad of [Number.NaN, 0, -3, Number.POSITIVE_INFINITY]) {
      const limiter = new SubnetLimiter({ maxPerSubnet: bad });
      expect(limiter.maxPerSubnet, String(bad)).toBe(DEFAULT_MAX_PER_SUBNET);
      limiter.attach(conns([]));
      expect(limiter.deny('/ip4/203.0.113.9/tcp/4001'), String(bad)).toBe(false);
    }
  });

  it('still honours a usable cap', () => {
    const limiter = new SubnetLimiter({ maxPerSubnet: 2 });
    limiter.attach(conns(['/ip4/203.0.113.1/tcp/1', '/ip4/203.0.113.2/tcp/1']));
    expect(limiter.deny('/ip4/203.0.113.9/tcp/4001')).toBe(true);
    expect(limiter.deny('/ip4/198.51.100.9/tcp/4001')).toBe(false);
  });
});
