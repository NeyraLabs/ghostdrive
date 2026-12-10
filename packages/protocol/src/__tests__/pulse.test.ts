import { describe, expect, it } from 'vitest';
import { solvePulseWork, verifyPulseJoin } from '../pulse.js';

describe('pulse join proof of work', () => {
  it('binds the method: work solved for one method does not verify as another', async () => {
    const bits = 10;
    // A nonce could in principle also clear the bar under another method's
    // hash; keep trying tickets until it does not, so the assertion is exact.
    for (let i = 0; ; i++) {
      const ticket = i.toString(16).padStart(64, '0');
      const nonce = await solvePulseWork(ticket, 'passkey', bits);
      if (verifyPulseJoin({ ticket, method: 'wallet', nonce }, bits)) continue;
      expect(verifyPulseJoin({ ticket, method: 'passkey', nonce }, bits)).toBe(true);
      expect(verifyPulseJoin({ ticket, method: 'wallet', nonce }, bits)).toBe(false);
      return;
    }
  });
});
