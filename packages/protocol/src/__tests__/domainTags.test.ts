import { describe, expect, it } from 'vitest';
import { Identity, base32Encode, randomBytes, signDeviceRecord, taggedBytes, verifyDeviceRecord, verifyTagged } from '../index.js';

const generateIdentity = (): Promise<Identity> => Identity.fromSeed(randomBytes(32));

describe('signed objects carry a domain tag', () => {
  it('device records are signed under the device tag and verify', async () => {
    const id = await generateIdentity();
    const rec = await signDeviceRecord(id, { deviceId: 'd1', name: 'Mac', added: 1 });
    expect(await verifyDeviceRecord(id.publicKey, rec)).toBe(true);
    expect(await verifyDeviceRecord(id.publicKey, { ...rec, name: 'Other' })).toBe(false);
  });

  it('a record signed before the tag (legacy bytes) still verifies', async () => {
    const id = await generateIdentity();
    const body = { deviceId: 'd1', name: 'Mac', added: 1 };
    const legacy = new TextEncoder().encode(JSON.stringify({ v: 1, deviceId: 'd1', name: 'Mac', peerId: null, added: 1 }));
    const sig = base32Encode(await id.sign(legacy));
    expect(await verifyDeviceRecord(id.publicKey, { ...body, sig })).toBe(true);
  });

  it('a signature made under one tag does not verify under another', async () => {
    const id = await generateIdentity();
    const payload = new TextEncoder().encode('same bytes');
    const sig = await id.sign(taggedBytes('device', payload));
    expect(await verifyTagged(id.publicKey, 'device', payload, sig)).toBe(true);
    expect(await verifyTagged(id.publicKey, 'ghost-receipt', payload, sig)).toBe(false);
  });
});
