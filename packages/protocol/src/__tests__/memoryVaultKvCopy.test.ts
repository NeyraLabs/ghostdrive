import { describe, expect, it } from 'vitest';
import { MemoryVaultKV } from '../vault.js';

describe('MemoryVaultKV', () => {
  it('copies records in and out, so mutating one cannot rewrite the stored vault record', async () => {
    const kv = new MemoryVaultKV();
    const record = { keyId: 'key-1', sealed: 'sealed-original', v: 2 as const, cid: 'bafyA' };
    await kv.put('key-1:bafyA', record);

    // Mutating the object handed to put must not reach the stored record.
    record.sealed = 'sealed-forged';
    expect(await kv.get('key-1:bafyA')).toEqual({ keyId: 'key-1', sealed: 'sealed-original', v: 2, cid: 'bafyA' });

    // Nor mutating a record handed back by get or values.
    const got = await kv.get('key-1:bafyA');
    (got as { sealed: string }).sealed = 'sealed-forged-again';
    const listed = await kv.values();
    (listed[0] as { sealed: string; cid: string }).sealed = 'sealed-forged-thrice';
    (listed[0] as { sealed: string; cid: string }).cid = 'bafyB';

    expect(await kv.get('key-1:bafyA')).toEqual({ keyId: 'key-1', sealed: 'sealed-original', v: 2, cid: 'bafyA' });
    expect(await kv.values()).toEqual([{ keyId: 'key-1', sealed: 'sealed-original', v: 2, cid: 'bafyA' }]);
    expect(await kv.get('key-1:missing')).toBeUndefined();
  });
});
