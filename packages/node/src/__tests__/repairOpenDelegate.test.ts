import { describe, expect, it } from 'vitest';
import { openRepair } from '../repair.js';

describe('openRepair delegates', () => {
  it('refuses a malformed or zero extra delegate before sending the approve', async () => {
    for (const extraDelegates of [['not-an-address'], ['0x123'], ['0x' + '0'.repeat(40)]]) {
      let sent = 0;
      const opts = { extraDelegates, send: async () => { sent++; return '0x' + '0'.repeat(64); } };
      await expect(openRepair(opts as never)).rejects.toThrow(/delegate/);
      expect(sent).toBe(0);
    }
  });
});
