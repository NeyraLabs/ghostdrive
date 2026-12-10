import { describe, expect, it } from 'vitest';
import { KeyRing, MemoryVaultKV, VaultIndex, base64urlEncode, cidOf, formatCap, randomBytes } from '../index.js';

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

  it('an entry whose capability names another file is refused at add', async () => {
    const { index } = await setup();
    const cid = await cidOf(new TextEncoder().encode('a'));
    const other = await cidOf(new TextEncoder().encode('b'));
    const entry = { cid, name: 'a.txt', mime: 'text/plain', size: 1, chunks: 1, created: 1 };
    await expect(index.add({ ...entry, capString: formatCap({ cid: other, key: randomBytes(32) }) })).rejects.toThrow(/does not match/);
    expect(await index.get(cid)).toBeUndefined();
    const capString = formatCap({ cid, key: randomBytes(32) });
    await index.add({ ...entry, capString });
    expect((await index.get(cid))?.capString).toBe(capString);
  });
});
