import { describe, expect, it } from 'vitest';
import * as Automerge from '@automerge/automerge';
import { KeyRing } from '../crypto.js';
import { MemoryBlockstore } from '../blockstore.js';
import { MemorySnapshotStore } from '../localIndex.js';
import { DocStore } from '../docstore.js';
import { Drive, readFile } from '../drive.js';
import { MemoryVaultKV, VaultIndex } from '../vault.js';
import { generateVaultRoot } from '../recovery.js';
import { rekeyVault } from '../rekey.js';

interface Note { title: string; body: string }
type Notes = Record<string, Note>;

const signature = new Uint8Array(65).fill(7); // stands in for a wallet signature

async function setup() {
  const blocks = new MemoryBlockstore();
  const heads = new MemorySnapshotStore();
  const kv = new MemoryVaultKV();
  const from = await KeyRing.fromSignature(signature);
  const to = await KeyRing.fromRootMaterial(generateVaultRoot());
  const docs = (keys: KeyRing) => new DocStore({ automerge: Automerge, blocks, keys, heads });
  return { blocks, heads, kv, from, to, docs };
}

describe('rekeyVault', () => {
  it('moves file records and documents to the new ring without touching file blocks', async () => {
    const { blocks, kv, from, to, docs } = await setup();
    const drive = new Drive(blocks, from);
    const put = await drive.putFile(new TextEncoder().encode('quarterly report'), { name: 'q3.txt' });
    const oldIndex = new VaultIndex(kv, from);
    await oldIndex.add({ cid: put.cap.cid, capString: put.capString, name: 'q3.txt', mime: 'text/plain', size: 16, chunks: 1, created: 1 });
    const oldDocs = docs(from);
    await oldDocs.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Plan', body: 'ship it' }; });
    const blockCount = async () => { let n = 0; for await (const key of blocks.keys()) { void key; n += 1; } return n; };
    const fileBlocks = await blockCount();

    const newDocs = docs(to);
    const report = await rekeyVault({ from, to, kv, docs: { from: oldDocs, to: newDocs, ids: ['notes:v1', 'profile:v1'] } });

    expect(report).toEqual({ files: 1, documents: ['notes:v1'], failed: [] });
    const moved = await new VaultIndex(kv, to).list();
    expect(moved.map((e) => e.name)).toEqual(['q3.txt']);
    expect(new TextDecoder().decode((await readFile(blocks, moved[0]!.capString)).bytes)).toBe('quarterly report');
    expect((await newDocs.get<Notes>('notes:v1')).n1).toEqual({ title: 'Plan', body: 'ship it' });
    // A fresh store on the new ring reads the document from its own sealed snapshot.
    expect((await docs(to).get<Notes>('notes:v1')).n1?.body).toBe('ship it');
    // Old records are kept, and only one new document block (the snapshot) was written.
    expect(await oldIndex.count()).toBe(1);
    expect(await blockCount()).toBe(fileBlocks + 1);
  });

  it('is idempotent and merges with what the new ring already has', async () => {
    const { kv, from, to, docs } = await setup();
    const oldDocs = docs(from);
    const newDocs = docs(to);
    await oldDocs.change<Notes>('notes:v1', (d) => { d.a = { title: 'old', body: '' }; });
    await newDocs.change<Notes>('notes:v1', (d) => { d.b = { title: 'new', body: '' }; });
    const opts = { from, to, kv, docs: { from: oldDocs, to: newDocs, ids: ['notes:v1'] } };
    await rekeyVault(opts);
    await rekeyVault(opts);
    expect(Object.keys(await newDocs.get<Notes>('notes:v1')).sort()).toEqual(['a', 'b']);
  });

  it('the new ring cannot be derived from the wallet signature', async () => {
    const { to } = await setup();
    expect((await KeyRing.fromSignature(signature)).keyId).not.toBe(to.keyId);
  });

  it('reports file records it cannot open instead of silently dropping them', async () => {
    const { blocks, kv, from, to } = await setup();
    const drive = new Drive(blocks, from);
    const put = await drive.putFile(new TextEncoder().encode('quarterly report'), { name: 'q3.txt' });
    const oldIndex = new VaultIndex(kv, from);
    await oldIndex.add({ cid: put.cap.cid, capString: put.capString, name: 'q3.txt', mime: 'text/plain', size: 16, chunks: 1, created: 1 });
    // A second record damaged in the KV store: counted, but list() cannot open it.
    await kv.put(`${from.keyId}:damaged`, { keyId: from.keyId, sealed: 'AAAA', v: 2, cid: 'damaged' });
    expect(await oldIndex.count()).toBe(2);
    expect(await oldIndex.list()).toHaveLength(1);

    const report = await rekeyVault({ from, to, kv });

    expect(report.files).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.error).toMatch(/1 file record/);
    expect(await new VaultIndex(kv, to).list()).toHaveLength(1);
  });

  it('refuses to rekey a ring onto itself', async () => {
    const { kv, from } = await setup();
    await expect(rekeyVault({ from, to: from, kv })).rejects.toThrow(/same/);
  });
});
