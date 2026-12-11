import { describe, expect, it } from 'vitest';
import { openRepair } from '../repair.js';

describe('openRepair', () => {
  it('refuses an unusable expiresAt or graceMs before sending the approve', async () => {
    for (const bad of [{ expiresAt: NaN }, { expiresAt: Infinity }, { expiresAt: 1.5 }, { graceMs: NaN }, { graceMs: -1 }, { graceMs: 1.5 }]) {
      let sent = 0;
      const opts = { ...bad, send: async () => { sent++; return '0x' + '0'.repeat(64); } };
      await expect(openRepair(opts as never)).rejects.toThrow(/expiresAt|graceMs/);
      expect(sent).toBe(0);
    }
  });
});
