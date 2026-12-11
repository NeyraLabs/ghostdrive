import { describe, expect, it } from 'vitest';
import { KeyRing } from '../crypto.js';
import { generateVaultRoot } from '../recovery.js';
import {
  Identity, aliasError, aliasRecordHash, formatGhostId, ghostIdOf, normalizeAlias, publicKeyOf,
  signDeviceRecord, verifyDeviceRecord, verifySignature,
} from '../identity.js';
import { base32Decode, base32Encode } from '../cid.js';

describe('ghost id', () => {
  it('base32 round-trips bytes of any length', () => {
    for (const n of [0, 1, 2, 5, 31, 32, 33]) {
      const b = crypto.getRandomValues(new Uint8Array(n));
      expect(base32Decode(base32Encode(b))).toEqual(b);
    }
    expect(base32Encode(new Uint8Array([0x66, 0x6f, 0x6f]))).toBe('mzxw6');
  });

  it('is the same identity on every device of a vault and differs between vaults', async () => {
    const root = generateVaultRoot();
    const a = await (await KeyRing.fromRootMaterial(root)).identity();
    const b = await (await KeyRing.fromRootMaterial(root)).identity();
    const other = await (await KeyRing.fromRootMaterial(generateVaultRoot())).identity();
    expect(a.ghostId).toBe(b.ghostId);
    expect(a.ghostId).toHaveLength(52);
    expect(a.ghostId).not.toBe(other.ghostId);
    expect(publicKeyOf(a.ghostId)).toEqual(a.publicKey);
    expect(ghostIdOf(a.publicKey)).toBe(a.ghostId);
    expect(formatGhostId(a.ghostId).split(' ')).toHaveLength(13);
  });

  it('signs and verifies; a different key or message fails', async () => {
    const id = await Identity.fromSeed(crypto.getRandomValues(new Uint8Array(32)));
    const msg = new TextEncoder().encode('hello');
    const sig = await id.sign(msg);
    expect(await verifySignature(id.publicKey, msg, sig)).toBe(true);
    expect(await verifySignature(id.publicKey, new TextEncoder().encode('hellp'), sig)).toBe(false);
    const other = await Identity.fromSeed(crypto.getRandomValues(new Uint8Array(32)));
    expect(await verifySignature(other.publicKey, msg, sig)).toBe(false);
  });

  it('device records carry a verifiable signature', async () => {
    const id = await Identity.fromSeed(crypto.getRandomValues(new Uint8Array(32)));
    const rec = await signDeviceRecord(id, { deviceId: 'd1', name: 'Chrome on macOS', added: 1 });
    expect(await verifyDeviceRecord(id.publicKey, rec)).toBe(true);
    expect(await verifyDeviceRecord(id.publicKey, { ...rec, name: 'Edge on Windows' })).toBe(false);
    // JSON spells NaN and Infinity as null: neither may be signed, nor swapped in afterwards.
    await expect(signDeviceRecord(id, { deviceId: 'd1', name: 'Chrome on macOS', added: NaN })).rejects.toThrow(/added/);
    await expect(signDeviceRecord(id, { deviceId: 'd1', name: 'Chrome on macOS', added: Infinity })).rejects.toThrow(/added/);
    expect(await verifyDeviceRecord(id.publicKey, { ...rec, added: NaN })).toBe(false);
  });

  it('aliases follow the rules and hash canonically', async () => {
    expect(normalizeAlias(' @Dana ')).toBe('dana');
    expect(aliasError('ro')).toMatch(/at least/);
    expect(aliasError('9dana')).toMatch(/starting with a letter/);
    expect(aliasError('dana_sky')).toBeNull();
    const h1 = await aliasRecordHash({ ghostId: 'x', relays: ['b', 'a'] });
    const h2 = await aliasRecordHash({ ghostId: 'x', relays: ['a', 'b'] });
    expect(h1).toEqual(h2);
  });
});
