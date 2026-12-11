import { describe, expect, it } from 'vitest';
import { openRepair } from '../repair.js';

describe('openRepair chainId', () => {
  it('refuses an unusable or mismatched chainId before sending the approve', async () => {
    for (const bad of [{ chainId: NaN }, { chainId: 0 }, { chainId: -1 }, { chainId: 1.5 }, { chainId: Infinity },
      { chainId: 1, walletClient: { chain: { id: 84532 } } }]) {
      let sent = 0;
      const opts = { ...bad, send: async () => { sent++; return '0x' + '0'.repeat(64); } };
      await expect(openRepair(opts as never)).rejects.toThrow(/chainId/);
      expect(sent).toBe(0);
    }
  });
});
