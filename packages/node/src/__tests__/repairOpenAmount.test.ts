import { describe, expect, it } from 'vitest';
import { openRepair } from '../repair.js';

describe('openRepair amount', () => {
  it('refuses a zero, negative or over-uint128 amount before sending the approve', async () => {
    for (const amount of [0n, -5n, 2n ** 128n]) {
      let sent = 0;
      const opts = { amount, send: async () => { sent++; return '0x' + '0'.repeat(64); } };
      await expect(openRepair(opts as never)).rejects.toThrow(/amount/);
      expect(sent).toBe(0);
    }
  });
});
