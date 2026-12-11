import { describe, expect, it } from 'vitest';
import { REWARD_POLICY, RewardLedger } from '../ledger.js';

describe('REWARD_POLICY', () => {
  it('is frozen, so one caller cannot raise the reward caps for every ledger', () => {
    expect(Object.isFrozen(REWARD_POLICY)).toBe(true);
    try {
      (REWARD_POLICY as { utilityCapPpm: number }).utilityCapPpm = 999_999_999;
    } catch {
      // Strict-mode assignment to a frozen object throws; either way the cap must not move.
    }
    expect(REWARD_POLICY.utilityCapPpm).toBe(10_000_000);

    const ledger = new RewardLedger();
    expect(() => ledger.setScore('c1', { qualityPpm: 500_000n, utilityPpm: 20_000_000n })).toThrow(/utility is capped/);
  });
});
