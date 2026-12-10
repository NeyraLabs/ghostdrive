import { describe, expect, it } from 'vitest';
import { PeerLimiter } from '../exchange.js';

describe('PeerLimiter under a flood of fresh peer ids', () => {
  it('does not reset an exhausted peer when 10,001 fresh ids arrive', () => {
    const limiter = new PeerLimiter(2, 10_000);
    expect(limiter.allow('attacker')).toBe(true);
    expect(limiter.allow('attacker')).toBe(true);
    expect(limiter.allow('attacker')).toBe(false);
    for (let i = 0; i < 10_001; i++) limiter.allow(`fresh-${i}`);
    // The attacker's live window survived the flood: still over budget.
    expect(limiter.allow('attacker')).toBe(false);
  });
});
