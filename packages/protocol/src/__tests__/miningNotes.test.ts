import { describe, expect, it } from 'vitest';
import { claimPublicKey, deriveNote, scanNotes, type PublishedNote } from '../miningNotes.js';

const secret = (v: number): Uint8Array => {
  const b = new Uint8Array(32);
  b[31] = v;
  return b;
};

describe('scanNotes', () => {
  it('finds a note derived for the claim key', () => {
    const claimSecret = secret(1);
    const { noteAddress, ephemeralPub } = deriveNote(claimPublicKey(claimSecret), secret(2));
    const good: PublishedNote = { noteAddress, ephemeralPub, epoch: 1, amount: 10n };
    expect(scanNotes(claimSecret, [good])).toHaveLength(1);
    expect(scanNotes(secret(3), [good])).toHaveLength(0);
  });

  it('skips a malformed note instead of hiding every valid note after it', () => {
    const claimSecret = secret(1);
    const { noteAddress, ephemeralPub } = deriveNote(claimPublicKey(claimSecret), secret(2));
    const good: PublishedNote = { noteAddress, ephemeralPub, epoch: 1, amount: 10n };
    // Compressed point whose x coordinate is outside the field range.
    const bad: PublishedNote = {
      noteAddress,
      ephemeralPub: `0x02${'ff'.repeat(32)}`,
      epoch: 1,
      amount: 10n,
    };
    const found = scanNotes(claimSecret, [bad, good]);
    expect(found).toHaveLength(1);
    expect(found[0]?.ephemeralPub).toBe(ephemeralPub);
  });

  it('still rejects an invalid claim secret', () => {
    expect(() => scanNotes(new Uint8Array(32), [])).toThrow(/claim secret/);
  });
});
