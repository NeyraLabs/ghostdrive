import { describe, expect, it } from 'vitest';
import { KeyRing } from '../crypto.js';
import { generateVaultRoot } from '../recovery.js';
import { signIdentityRecord, verifyIdentityRecord, type IdentityRecord } from '../messages.js';

describe('identity record spelling', () => {
  it('refuses respellings of a signed record that spell the same signed bytes', async () => {
    const keys = await KeyRing.fromRootMaterial(generateVaultRoot());
    const rec = await signIdentityRecord(await keys.identity(), await keys.mailbox(), { reach: ['a', 'b'] });
    expect(await verifyIdentityRecord(rec)).toBe(true);
    // recordBytes reads a reach string as its characters, a null alias as an absent one, an empty reach as absent
    expect(await verifyIdentityRecord({ ...rec, reach: 'ab' } as unknown as IdentityRecord)).toBe(false);
    expect(await verifyIdentityRecord({ ...rec, alias: null } as unknown as IdentityRecord)).toBe(false);
    const bare = await signIdentityRecord(await keys.identity(), await keys.mailbox());
    expect(await verifyIdentityRecord(bare)).toBe(true);
    expect(await verifyIdentityRecord({ ...bare, reach: [] })).toBe(false);
    expect(await verifyIdentityRecord({ ...bare, sig: bare.sig.toUpperCase() })).toBe(false);
  });
});
