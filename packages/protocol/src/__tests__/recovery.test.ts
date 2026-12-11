import { describe, expect, it } from 'vitest';
import { KeyRing, randomBytes } from '../crypto.js';
import { generateVaultRoot, phraseToRoot, rootToPhrase, unwrapRoot, wrapRoot, PASSKEY_PRF_SALT } from '../recovery.js';

describe('recovery phrase', () => {
  it('round-trips a vault root through 24 words, ignoring case and spacing', async () => {
    const root = generateVaultRoot();
    const phrase = rootToPhrase(root);
    expect(phrase.split(' ')).toHaveLength(24);
    expect(phraseToRoot(`  ${phrase.toUpperCase().replace(/ /g, '   ')} \n`)).toEqual(root);
    const a = await KeyRing.fromRootMaterial(root);
    const b = await KeyRing.fromRootMaterial(phraseToRoot(phrase));
    expect(b.keyId).toBe(a.keyId);
  });

  it('rejects a wrong word, a bad checksum and a short phrase', () => {
    // A fixed root: with a random one, swapping two words keeps the 8-bit checksum valid about 1 time in 256.
    const words = rootToPhrase(new Uint8Array(32).fill(1)).split(' ');
    expect(() => phraseToRoot([...words.slice(0, 23), 'notaword'].join(' '))).toThrow(/not valid/);
    const swapped = [...words]; [swapped[0], swapped[1]] = [swapped[1] as string, swapped[0] as string];
    expect(() => phraseToRoot(swapped.join(' '))).toThrow(/not valid/);
    expect(() => phraseToRoot(words.slice(0, 12).join(' '))).toThrow(/24 words/);
  });
});

describe('passkey wrap', () => {
  it('opens only with the same PRF output and credential id', async () => {
    const root = generateVaultRoot();
    const prf = randomBytes(32);
    const w = await wrapRoot(root, prf, 'cred-1', 'k');
    expect(await unwrapRoot(w, prf)).toEqual(root);
    await expect(unwrapRoot(w, randomBytes(32))).rejects.toThrow(/does not open/);
    await expect(unwrapRoot({ ...w, credentialId: 'cred-2' }, prf)).rejects.toThrow(/does not open/);
    await expect(unwrapRoot({ ...w, v: 2 } as unknown as typeof w, prf)).rejects.toThrow(/unsupported wrapped root/);
    expect(w.sealed).not.toContain(Buffer.from(root).toString('base64url'));
  });

  it('uses a fixed 32-byte PRF salt', () => {
    expect(PASSKEY_PRF_SALT).toHaveLength(32);
  });
});
