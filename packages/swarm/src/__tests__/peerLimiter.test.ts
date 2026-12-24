import { describe, expect, it } from 'vitest';
import { PeerLimiter } from '../exchange.js';

describe('the block-exchange peer limiter under a fresh-id flood (#19)', () => {
  it('does not reset an over-limit peer when fresh ids flood past the window cap', () => {
    const limiter = new PeerLimiter(3, 60_000, 8);
    expect(limiter.allow('attacker')).toBe(true);
    expect(limiter.allow('attacker')).toBe(true);
    expect(limiter.allow('attacker')).toBe(true);
    expect(limiter.allow('attacker')).toBe(false); // over the limit
    for (let i = 0; i < 64; i++) limiter.allow(`fresh-${i}`);
    expect(limiter.allow('attacker')).toBe(false); // budget not handed back
  });

  it('still admits a genuine new peer while the map is full of live windows', () => {
    const limiter = new PeerLimiter(3, 60_000, 8);
    for (let i = 0; i < 32; i++) limiter.allow(`fresh-${i}`);
    expect(limiter.allow('genuine-new-peer')).toBe(true);
    expect(limiter.allow('genuine-new-peer')).toBe(true);
  });

  it('keeps counting a busy peer across floods and only frees it after its window', () => {
    const limiter = new PeerLimiter(2, 60_000, 4);
    expect(limiter.allow('busy')).toBe(true);
    expect(limiter.allow('busy')).toBe(true);
    for (let i = 0; i < 16; i++) limiter.allow(`fresh-${i}`);
    expect(limiter.allow('busy')).toBe(false);
  });
});
