import { describe, expect, it } from 'vitest';
import { Mailbox } from '../messages.js';

describe('Mailbox keys', () => {
  it('hands out copies, so mutating one cannot change the boxKey the mailbox advertises', async () => {
    const mailbox = await Mailbox.fromSeed(new Uint8Array(32).fill(3));
    const boxKey = mailbox.boxKey;
    const legacyBoxKey = mailbox.legacyBoxKey;
    const pq = mailbox.pqPublicKey;
    const legacy = mailbox.publicKey;
    pq[0] = (pq[0] as number) ^ 0xff;
    legacy[0] = (legacy[0] as number) ^ 0xff;
    expect(mailbox.boxKey).toBe(boxKey);
    expect(mailbox.legacyBoxKey).toBe(legacyBoxKey);
    expect(mailbox.pqPublicKey).not.toBe(pq);
    expect(mailbox.publicKey).not.toBe(legacy);
  });
});
