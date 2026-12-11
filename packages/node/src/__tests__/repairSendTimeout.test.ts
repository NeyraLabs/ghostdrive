import { describe, expect, it } from 'vitest';
import { sendRepairTicket } from '../repair.js';

describe('sendRepairTicket', () => {
  it('an unusable timeout falls back instead of throwing before the dial', async () => {
    for (const bad of [NaN, Infinity, -1, 1.5]) {
      let dialled = 0;
      const node = { dialProtocol: async () => { dialled++; throw new Error('dial reached'); } };
      await expect(sendRepairTicket(node as never, {} as never, {} as never, bad)).rejects.toThrow('dial reached');
      expect(dialled).toBe(1);
    }
  });
});
