import { describe, expect, it } from 'vitest';
import { RewardLedger } from '../ledger.js';

describe('RewardLedger challenge window', () => {
  it('refuses a window that is not a real time span, so it cannot finalize at once', async () => {
    await expect(new RewardLedger().computeBatch(1, 100n, Number.NaN, 1000)).rejects.toThrow(/challenge window/);
    await expect(new RewardLedger().computeBatch(1, 100n, 0, Number.NaN)).rejects.toThrow(/challenge window/);
    await expect(new RewardLedger().computeBatch(1, 100n, 0, -1)).rejects.toThrow(/challenge window/);
    const ledger = new RewardLedger();
    await ledger.computeBatch(1, 100n, 0, 1000);
    expect(() => ledger.finalize(1, Number.NaN)).toThrow(/challenge window/);
    expect(() => ledger.finalize(1, 999)).toThrow(/challenge window is still open/);
    expect(ledger.finalize(1, 1000).status).toBe('final');
  });
});
