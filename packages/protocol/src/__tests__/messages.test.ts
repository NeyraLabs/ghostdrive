import { describe, expect, it } from 'vitest';
import { KeyRing } from '../crypto.js';
import { generateVaultRoot } from '../recovery.js';
import { base32Decode, base32Encode } from '../cid.js';
import { identityCid, openMessage, sealMessage, signIdentityRecord, verifyEnvelope, verifyIdentityRecord } from '../messages.js';

async function person() {
  const keys = await KeyRing.fromRootMaterial(generateVaultRoot());
  return { keys, id: await keys.identity(), box: await keys.mailbox() };
}

describe('messages between Ghost IDs', () => {
  it('the mailbox is the same on every device of a vault', async () => {
    const root = generateVaultRoot();
    const a = await (await KeyRing.fromRootMaterial(root)).mailbox();
    const b = await (await KeyRing.fromRootMaterial(root)).mailbox();
    expect(a.boxKey).toBe(b.boxKey);
    expect(a.publicKey).toHaveLength(32);
  });

  it('seals to a recipient, who opens it; others cannot', async () => {
    const dana = await person();
    const anna = await person();
    const eve = await person();
    const env = await sealMessage(dana.id, dana.box, { ghostId: anna.id.ghostId, boxKey: anna.box.boxKey }, { text: 'see you at dawn', at: 1234, alias: 'dana' });
    expect(env.to).toBe(anna.id.ghostId);
    expect(env.from).toBe(dana.id.ghostId);
    // with its space: four random letters of the ciphertext spelt 'dawn' now and then; no encoding of it has a space
    expect(JSON.stringify(env)).not.toContain('at dawn');
    expect(await verifyEnvelope(env)).toBe(true);
    const opened = await openMessage(env, { ghostId: anna.id.ghostId, mailbox: anna.box });
    expect(opened.body).toEqual({ text: 'see you at dawn', at: 1234, alias: 'dana', boxKey: dana.box.boxKey });
    await expect(openMessage(env, { ghostId: eve.id.ghostId, mailbox: eve.box })).rejects.toThrow(/not addressed/);
    await expect(openMessage(env, { ghostId: anna.id.ghostId, mailbox: eve.box })).rejects.toThrow(/could not open/);
  });

  it('rejects a tampered or re-addressed envelope', async () => {
    const dana = await person();
    const anna = await person();
    const env = await sealMessage(dana.id, dana.box, { ghostId: anna.id.ghostId, boxKey: anna.box.boxKey }, { text: 'hi', at: 1 });
    // Flip a character in the middle: the last base32 character may carry only padding bits, which decode to the same bytes.
    const mid = env.ct.length >> 1;
    expect(await verifyEnvelope({ ...env, ct: env.ct.slice(0, mid) + (env.ct[mid] === 'a' ? 'b' : 'a') + env.ct.slice(mid + 1) })).toBe(false);
    expect(await verifyEnvelope({ ...env, from: (await person()).id.ghostId })).toBe(false);
    await expect(openMessage({ ...env, to: dana.id.ghostId }, { ghostId: dana.id.ghostId, mailbox: dana.box })).rejects.toThrow();
  });

  it('identity records are self-authenticating and the rendezvous is deterministic', async () => {
    const dana = await person();
    const rec = await signIdentityRecord(dana.id, dana.box, { alias: 'dana', reach: ['/ip4/1.2.3.4/tcp/4369'] });
    expect(await verifyIdentityRecord(rec)).toBe(true);
    expect(await verifyIdentityRecord({ ...rec, alias: 'eve' })).toBe(false);
    expect(await identityCid(dana.id.ghostId)).toBe(await identityCid(dana.id.ghostId.toUpperCase()));
    expect(await identityCid(dana.id.ghostId)).not.toBe(await identityCid((await person()).id.ghostId));
  });
});

// The signed bytes were `to|from|eph|id` + iv + ct with no lengths, so a carrier could re-cut a signed
// envelope (the iv/ct boundary, an id or eph of another length) into new-id variants that still verified.
describe('one way to read a signed envelope', () => {
  const recut = (iv: string, ct: string, n: number): { iv: string; ct: string } => {
    const bytes = new Uint8Array([...base32Decode(iv), ...base32Decode(ct)]);
    return { iv: base32Encode(bytes.slice(0, 12 + n)), ct: base32Encode(bytes.slice(12 + n)) };
  };

  it('refuses an envelope whose iv/ct boundary was moved, in v1 and v2', async () => {
    const a = await person();
    const b = await person();
    const v2 = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.boxKey }, { text: 'hi', at: 1 });
    const v1 = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.legacyBoxKey }, { text: 'hi', at: 1 });
    for (const env of [v1, v2]) {
      expect(await verifyEnvelope(env)).toBe(true);
      // the same signed bytes, cut 5 bytes later: the signature still holds over them
      expect(await verifyEnvelope({ ...env, ...recut(env.iv, env.ct, 5) })).toBe(false);
    }
  });

  it('refuses ids, keys and Ghost IDs in any other spelling or length', async () => {
    const a = await person();
    const b = await person();
    const env = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.legacyBoxKey }, { text: 'hi', at: 1 });
    if (env.v !== 1) throw new Error('expected a v1 envelope');
    expect(await verifyEnvelope({ ...env, id: env.id.toUpperCase() })).toBe(false);
    expect(await verifyEnvelope({ ...env, id: env.id + 'aa' })).toBe(false);
    expect(await verifyEnvelope({ ...env, eph: `${env.eph}|x` })).toBe(false);
    expect(await verifyEnvelope({ ...env, to: `${env.to}|` })).toBe(false);
  });

  it('refuses ct, sig and kem in any other spelling', async () => {
    const a = await person();
    const b = await person();
    const v1 = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.legacyBoxKey }, { text: 'hi', at: 1 });
    const v2 = await sealMessage(a.id, a.box, { ghostId: b.id.ghostId, boxKey: b.box.boxKey }, { text: 'hi', at: 1 });
    for (const env of [v1, v2]) {
      expect(await verifyEnvelope(env)).toBe(true);
      expect(await verifyEnvelope({ ...env, ct: env.ct.toUpperCase() })).toBe(false);
      expect(await verifyEnvelope({ ...env, ct: `${env.ct}==` })).toBe(false);
      expect(await verifyEnvelope({ ...env, sig: env.sig.toUpperCase() })).toBe(false);
      expect(await verifyEnvelope({ ...env, sig: `${env.sig}===` })).toBe(false);
    }
    if (v2.v !== 2) throw new Error('expected a v2 envelope');
    expect(await verifyEnvelope({ ...v2, kem: v2.kem.toUpperCase() })).toBe(false);
    expect(await verifyEnvelope({ ...v2, kem: `${v2.kem}==` })).toBe(false);
  });
});
