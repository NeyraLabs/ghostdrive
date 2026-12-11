import { describe, expect, it } from 'vitest';
import { openRepair } from '../repair.js';

describe('openRepair', () => {
  it('refuses a past expiry or an unusable budget before sending the approve', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // a past expiry reverts in RepairVault.open only after the approve lands; a zero budget opens an
    // empty budget that blocks re-opening; past uint128 the approve lands and the vault call cannot encode
    for (const bad of [
      { amount: 0n }, { amount: -5n }, { amount: 2n ** 128n },
      { expiresAt: nowSec - 86_400 }, { expiresAt: 1 },
    ]) {
      let sent = 0;
      const opts = { ...bad, send: async () => { sent++; return '0x' + '0'.repeat(64); } };
      await expect(openRepair(opts as never)).rejects.toThrow(/repair (budget|expiresAt)/);
      expect(sent).toBe(0);
    }
  });
});
