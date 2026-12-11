import { describe, expect, it } from 'vitest';
import { solvePulseWork, verifyPulseJoin } from '../pulse.js';

const ticket = '0'.repeat(64);

describe('pulse join proof of work', () => {
  it('refuses work parameters it cannot use instead of hanging or passing everything', async () => {
    // a slice of 0 never yields, so the abort signal would never be seen; bits past the hash length never finish
    await expect(solvePulseWork(ticket, 18, 0)).rejects.toThrow(RangeError);
    await expect(solvePulseWork(ticket, 257)).rejects.toThrow(RangeError);
    await expect(solvePulseWork(ticket, -1)).rejects.toThrow(RangeError);
    expect(verifyPulseJoin({ ticket, method: 'phrase', nonce: 0 }, -1)).toBe(false);
    expect(verifyPulseJoin({ ticket, method: 'phrase', nonce: 0 }, 257)).toBe(false);
    expect(verifyPulseJoin({ ticket, method: 'phrase', nonce: 0 }, 0)).toBe(true);
    const nonce = await solvePulseWork(ticket, 8, 16);
    expect(verifyPulseJoin({ ticket, method: 'phrase', nonce }, 8)).toBe(true);
  });
});
