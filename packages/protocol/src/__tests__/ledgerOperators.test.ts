import { describe, expect, it } from 'vitest';
import { RewardLedger } from '../ledger.js';

describe('RewardLedger.operators', () => {
  it('hands out a copy, so mutating it cannot admit a new operator', async () => {
    const ledger = new RewardLedger({ operators: ['alice'] });
    const before = await ledger.policyHash();

    (ledger.operators as Set<string>).add('mallory');
    (ledger.operators as Set<string>).delete('alice');

    expect(ledger.operators?.has('alice')).toBe(true);
    expect(ledger.operators?.has('mallory')).toBe(false);
    expect(await ledger.policyHash()).toBe(before);
  });

  it('stays null for an open ledger', () => {
    expect(new RewardLedger().operators).toBeNull();
  });
});
