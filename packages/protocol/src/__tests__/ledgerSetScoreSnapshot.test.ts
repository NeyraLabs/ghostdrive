import { describe, expect, it } from 'vitest';
import { RewardLedger, type Score } from '../ledger.js';

describe('RewardLedger.setScore', () => {
  it('snapshots the score, so mutating the caller object cannot bypass the caps', () => {
    const ledger = new RewardLedger();
    // Simulate a verified applied contribution without building a receipt chain.
    (ledger as unknown as { used: Map<string, { job: string }> }).used.set('c1', { job: 'j1' });
    const score: Score = { qualityPpm: 500_000n, utilityPpm: 1_000_000n };
    ledger.setScore('c1', score);
    expect(ledger.weights().get('c1')).toBe(250_000n);

    (score as { qualityPpm: bigint }).qualityPpm = 10_000_000n;
    (score as { utilityPpm: bigint }).utilityPpm = 100_000_000n;
    expect(ledger.weights().get('c1')).toBe(250_000n);
  });

  it('snapshots the score, so utility cannot appear after the E5 gate saw none', () => {
    const ledger = new RewardLedger({ operators: ['op'] });
    (ledger as unknown as { used: Map<string, { job: string }> }).used.set('c1', { job: 'j1' });
    const score: Score = { qualityPpm: 500_000n, utilityPpm: 0n };
    ledger.setScore('c1', score);

    (score as { utilityPpm: bigint }).utilityPpm = 1_000_000n;
    expect(ledger.weights().has('c1')).toBe(false);
  });
});
