import { describe, expect, it } from 'vitest';
import { KeyRing, MemoryVaultKV, VaultIndex, base64urlEncode, randomBytes } from '../index.js';

async function setup() {
  const keys = await KeyRing.fromSignature(randomBytes(65));
  const kv = new MemoryVaultKV();
  return { keys, kv, index: new VaultIndex(kv, keys) };
}

describe('vault index records are bound to their storage key', () => {
  it('a ciphertext swapped between two keys is refused', async () => {
    const { keys, kv, index } = await setup();
    const entries = ['bafyA', 'bafyB'].map((cid, i) => ({ cid, name: `${cid}.txt`, mime: 'text/plain', size: i + 1, chunks: 1, created: i }));
    // write v2 records directly (bypassing parseCap), the way add() seals them
    for (const e of entries) {
      const key = `${keys.keyId}:${e.cid}`;
      const sealed = await keys.sealBytes(new TextEncoder().encode(JSON.stringify(e)), `vault-index/v2/${key}`);
      await kv.put(key, { keyId: keys.keyId, sealed: base64urlEncode(sealed), v: 2, cid: e.cid });
    }
    const a = await kv.get(`${keys.keyId}:bafyA`);
    const b = await kv.get(`${keys.keyId}:bafyB`);
    await kv.put(`${keys.keyId}:bafyA`, { ...b!, cid: 'bafyA' });
    await kv.put(`${keys.keyId}:bafyB`, { ...a!, cid: 'bafyB' });
    await expect(index.get('bafyA')).rejects.toThrow();
    expect(await index.list()).toEqual([]);
  });

  it('a legacy v1 record whose contents name another file is refused, a matching one upgrades to v2', async () => {
    const { keys, kv, index } = await setup();
    const e = { cid: 'bafyB', name: 'b.txt', mime: 'text/plain', size: 2, chunks: 1, created: 2 };
    const sealed = base64urlEncode(await keys.sealJSON(e));
    await kv.put(`${keys.keyId}:bafyA`, { keyId: keys.keyId, sealed });
    await expect(index.get('bafyA')).rejects.toThrow(/does not belong/);
    await kv.put(`${keys.keyId}:bafyB`, { keyId: keys.keyId, sealed });
    // the matching legacy record reads; the upgrade goes through add(), which also validates the cap
    expect((await index.get('bafyB'))?.name).toBe('b.txt');
  });
});

describe('vault index list is bound to the storage key', () => {
  it('whole records swapped between keys, and a record naming another cid, are not listed', async () => {
    const { keys, kv, index } = await setup();
    const entries = ['bafyA', 'bafyB', 'bafyD'].map((cid, i) => ({ cid, name: `${cid}.txt`, mime: 'text/plain', size: i + 1, chunks: 1, created: i }));
    for (const e of entries) {
      const key = `${keys.keyId}:${e.cid}`;
      const sealed = await keys.sealBytes(new TextEncoder().encode(JSON.stringify(e)), `vault-index/v2/${key}`);
      await kv.put(key, { keyId: keys.keyId, sealed: base64urlEncode(sealed), v: 2, cid: e.cid });
    }
    // swap the two whole records, cid fields and all: each still opens, but neither sits under its own key
    const a = await kv.get(`${keys.keyId}:bafyA`);
    const b = await kv.get(`${keys.keyId}:bafyB`);
    await kv.put(`${keys.keyId}:bafyA`, b!);
    await kv.put(`${keys.keyId}:bafyB`, a!);
    // a record sealed for bafyC whose contents name another file entirely
    const phantom = { cid: 'bafyOther', name: 'other.txt', mime: 'text/plain', size: 9, chunks: 1, created: 9 };
    const phantomKey = `${keys.keyId}:bafyC`;
    const phantomSealed = await keys.sealBytes(new TextEncoder().encode(JSON.stringify(phantom)), `vault-index/v2/${phantomKey}`);
    await kv.put(phantomKey, { keyId: keys.keyId, sealed: base64urlEncode(phantomSealed), v: 2, cid: 'bafyC' });
    expect((await index.list()).map((e) => e.cid)).toEqual(['bafyD']);
    await expect(index.get('bafyA')).rejects.toThrow();
  });
});
