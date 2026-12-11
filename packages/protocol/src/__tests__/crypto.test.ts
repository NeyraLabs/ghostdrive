import { describe, expect, it } from 'vitest';
import {
  ContentCipher, KeyRing, generateIdentityKeyPair, openFromSender, sealForRecipient, randomBytes, base64urlDecode, base64urlEncode,
} from '../crypto.js';
import { sha256 } from '../cid.js';

const sig = randomBytes(65);

describe('KeyRing', () => {
  it('derives the same ring from the same signature and different rings otherwise', async () => {
    const a = await KeyRing.fromSignature(sig);
    const b = await KeyRing.fromSignature(sig);
    const c = await KeyRing.fromSignature(randomBytes(65));
    expect(a.keyId).toBe(b.keyId);
    expect(a.keyId).not.toBe(c.keyId);
    expect(a.keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('convergent file keys depend on user and plaintext; random keys never repeat', async () => {
    const a = await KeyRing.fromSignature(sig);
    const c = await KeyRing.fromSignature(randomBytes(65));
    const h1 = await sha256(new Uint8Array([1, 2, 3]));
    const h2 = await sha256(new Uint8Array([1, 2, 4]));
    expect(await a.fileKey(h1, 'convergent')).toEqual(await a.fileKey(h1, 'convergent'));
    expect(await a.fileKey(h1, 'convergent')).not.toEqual(await a.fileKey(h2, 'convergent'));
    expect(await a.fileKey(h1, 'convergent')).not.toEqual(await c.fileKey(h1, 'convergent'));
    expect(await a.fileKey(h1, 'random')).not.toEqual(await a.fileKey(h1, 'random'));
  });

  it('wraps and unwraps keys, rejects foreign wraps', async () => {
    const a = await KeyRing.fromSignature(sig);
    const c = await KeyRing.fromSignature(randomBytes(65));
    const k = randomBytes(32);
    const w = await a.wrap(k);
    expect(await a.unwrap(w)).toEqual(k);
    await expect(c.unwrap(w)).rejects.toThrow(/authentication failed/);
  });

  it('seals and opens index JSON', async () => {
    const a = await KeyRing.fromSignature(sig);
    const sealed = await a.sealJSON({ name: 'secret.pdf', n: 1 });
    expect(await a.openJSON(sealed)).toEqual({ name: 'secret.pdf', n: 1 });
  });
});

describe('ContentCipher', () => {
  it('is deterministic per (key, chunk) and authenticated', async () => {
    const k = randomBytes(32);
    const c1 = await ContentCipher.fromKey(k);
    const c2 = await ContentCipher.fromKey(k);
    const chunk = randomBytes(5000);
    const b1 = await c1.encryptChunk(chunk);
    const b2 = await c2.encryptChunk(chunk);
    expect(b1).toEqual(b2);
    expect(await c1.decryptChunk(b1)).toEqual(chunk);
    const tampered = b1.slice(); tampered[100] = (tampered[100] as number) ^ 0x80;
    await expect(c1.decryptChunk(tampered)).rejects.toThrow(/authentication failed/);
    // manifest and chunk domains are separated
    await expect(c1.decryptManifest(b1)).rejects.toThrow();
  });

  it('different plaintexts get different IVs', async () => {
    const c = await ContentCipher.fromKey(randomBytes(32));
    const a = await c.encryptChunk(new Uint8Array([1]));
    const b = await c.encryptChunk(new Uint8Array([2]));
    expect(a.subarray(0, 12)).not.toEqual(b.subarray(0, 12));
  });
});

describe('sharing', () => {
  it('seals a content key to a recipient and nobody else', async () => {
    const alice = await generateIdentityKeyPair();
    const mallory = await generateIdentityKeyPair();
    const k = randomBytes(32);
    const sealed = await sealForRecipient(k, alice.publicKeyJwk);
    expect(await openFromSender(sealed, alice)).toEqual(k);
    await expect(openFromSender(sealed, mallory)).rejects.toThrow();
  });
  it('base64url round-trips', () => {
    for (let n = 0; n < 10; n++) {
      const b = randomBytes(n);
      expect(base64urlDecode(base64urlEncode(b))).toEqual(b);
    }
  });
});

describe('randomBytes', () => {
  it('refuses a length that is not a non-negative integer instead of returning fewer bytes', () => {
    for (const n of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
      expect(() => randomBytes(n)).toThrow(RangeError);
    }
    expect(randomBytes(0)).toHaveLength(0);
    expect(randomBytes(32)).toHaveLength(32);
  });
});
