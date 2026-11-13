import { describe, expect, it } from 'vitest';
import { KeyRing } from '../crypto.js';
import { generateVaultRoot } from '../recovery.js';
import {
  XWING_CIPHERTEXT_BYTES, XWING_PUBLIC_KEY_BYTES, boxKeyVersion, openMessage, sealMessage, signIdentityRecord, verifyEnvelope,
  verifyIdentityRecord, type EnvelopeV2,
} from '../messages.js';
import { base32Decode } from '../cid.js';

async function person() {
  const keys = await KeyRing.fromRootMaterial(generateVaultRoot());
  return { keys, id: await keys.identity(), box: await keys.mailbox() };
}

describe('post-quantum hybrid messages (X-Wing: X25519 + ML-KEM-768)', () => {
  it('advertises an X-Wing mailbox key and seals v2 to it by default', async () => {
    const a = await person();
    const b = await person();
    expect(base32Decode(b.box.boxKey)).toHaveLength(XWING_PUBLIC_KEY_BYTES);
    expect(boxKeyVersion(b.box.boxKey)).toBe(2);
    const env = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.boxKey }, { text: 'quantum-safe', at: 1, cap: 'drive369:v3:bafkre…' });
    expect(env.v).toBe(2);
    expect(base32Decode((env as EnvelopeV2).kem)).toHaveLength(XWING_CIPHERTEXT_BYTES);
    expect('eph' in env).toBe(false);
    const opened = await openMessage(env, { ghostId: b.id.ghostId, mailbox: b.box });
    expect(opened.pq).toBe(true);
    expect(opened.body.text).toBe('quantum-safe');
    // The reply goes back hybrid too: the body carries the sender's X-Wing key.
    expect(boxKeyVersion(opened.body.boxKey)).toBe(2);
  });

  it('still seals v1 to a saved 32-byte X25519 key, and the same mailbox opens it', async () => {
    const a = await person();
    const b = await person();
    expect(base32Decode(b.box.legacyBoxKey)).toHaveLength(32);
    const env = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.legacyBoxKey }, { text: 'old contact', at: 2 });
    expect(env.v).toBe(1);
    const opened = await openMessage(env, { ghostId: b.id.ghostId, mailbox: b.box });
    expect(opened.pq).toBe(false);
    expect(opened.body.text).toBe('old contact');
  });

  it('refuses a swapped KEM ciphertext, another mailbox, and malformed keys', async () => {
    const a = await person();
    const b = await person();
    const eve = await person();
    const env = (await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.boxKey }, { text: 'x', at: 3 })) as EnvelopeV2;
    const other = (await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.boxKey }, { text: 'y', at: 4 })) as EnvelopeV2;
    expect(await verifyEnvelope({ ...env, kem: other.kem })).toBe(false); // the KEM ciphertext is signed
    await expect(openMessage({ ...env, kem: other.kem }, { ghostId: b.id.ghostId, mailbox: b.box })).rejects.toThrow();
    await expect(openMessage({ ...env, to: eve.id.ghostId }, { ghostId: eve.id.ghostId, mailbox: eve.box })).rejects.toThrow();
    expect(await verifyEnvelope({ ...env, kem: env.kem.slice(0, 100) })).toBe(false);
    expect(() => boxKeyVersion(b.box.boxKey.slice(0, 40))).toThrow(/X-Wing/);
    await expect(sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: 'aaaa' }, { text: 'z', at: 5 })).rejects.toThrow();
  });

  it('identity records carry the X-Wing key and verify; the key is the same on every device', async () => {
    const root = generateVaultRoot();
    const k1 = await KeyRing.fromRootMaterial(root);
    const k2 = await KeyRing.fromRootMaterial(root);
    expect((await k1.mailbox()).boxKey).toBe((await k2.mailbox()).boxKey);
    const rec = await signIdentityRecord(await k1.identity(), await k1.mailbox(), { alias: 'dana' });
    expect(boxKeyVersion(rec.boxKey)).toBe(2);
    expect(await verifyIdentityRecord(rec)).toBe(true);
    expect(await verifyIdentityRecord({ ...rec, boxKey: (await k1.mailbox()).legacyBoxKey })).toBe(false); // signed field
  });
});
