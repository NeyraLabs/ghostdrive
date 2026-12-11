import { describe, expect, it } from 'vitest';
import { checkPhrase, isRecoveryWord, RECOVERY_WORDS, rootToPhrase } from '../recovery.js';

describe('RECOVERY_WORDS', () => {
  it('is a frozen copy, so one caller cannot rewrite the word list every phrase check reads', () => {
    const words = rootToPhrase(new Uint8Array(32).fill(1)).split(' ');
    expect(checkPhrase(words)).toBe('ok');
    expect(Object.isFrozen(RECOVERY_WORDS)).toBe(true);
    expect(() => { (RECOVERY_WORDS as string[])[0] = 'notaword'; }).toThrow();
    expect(RECOVERY_WORDS[0]).toBe('abandon');
    expect(isRecoveryWord('abandon')).toBe(true);
    expect(checkPhrase(words)).toBe('ok');
  });
});
