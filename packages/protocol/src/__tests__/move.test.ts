import { describe, expect, it } from 'vitest';
import * as Automerge from '@automerge/automerge';
import { KeyRing } from '../crypto.js';
import { MemoryBlockstore } from '../blockstore.js';
import { MemorySnapshotStore } from '../localIndex.js';
import { DocStore } from '../docstore.js';
import { Drive, readFile } from '../drive.js';
import { MemoryVaultKV, VaultIndex } from '../vault.js';
import { generateVaultRoot } from '../recovery.js';
import { MOVE_DOC, MoveError, moveStatus, moveVault, previousGhostIds, signSuccession, verifySuccession, type MoveDoc } from '../move.js';

type Notes = Record<string, { title: string }>;
const IDS = ['notes:v1', 'profile:v1', 'chat:v1', 'settings:v1'];

async function setup() {
  const blocks = new MemoryBlockstore();
  const heads = new MemorySnapshotStore();
  const kv = new MemoryVaultKV();
  const from = await KeyRing.fromRootMaterial(generateVaultRoot());
  const to = await KeyRing.fromRootMaterial(generateVaultRoot());
  const docs = (keys: KeyRing): DocStore => new DocStore({ automerge: Automerge, blocks, keys, heads });
  const oldDocs = docs(from);
  await oldDocs.change<Notes>('notes:v1', (d) => { d.a = { title: 'Plan' }; d.b = { title: 'Budget' }; });
  await oldDocs.change<Record<string, unknown>>('chat:v1', (d) => { d.threads = { t1: { title: 'Hello' } }; });
  await oldDocs.change<Record<string, unknown>>('settings:v1', (d) => { d.ui = { theme: 'dark' }; });
  const drive = new Drive(blocks, from);
  const put = await drive.putFile(new TextEncoder().encode('passport scan'), { name: 'passport.pdf' });
  await new VaultIndex(kv, from).add({ cid: put.cap.cid, capString: put.capString, name: 'passport.pdf', mime: 'application/pdf', size: 13, chunks: 1, created: 1 });
  return { blocks, kv, from, to, docs, oldDocs };
}

const identity = async (): Promise<Awaited<ReturnType<KeyRing['identity']>>> => (await KeyRing.fromRootMaterial(generateVaultRoot())).identity();

describe('succession', () => {
  it('is signed by both identities and breaks when anything changes', async () => {
    const [a, b] = await Promise.all([identity(), identity()]);
    const s = await signSuccession(a, b, 1000);
    expect(await verifySuccession(s)).toBe(true);
    expect(await verifySuccession({ ...s, at: 1001 })).toBe(false);
    expect(await verifySuccession({ ...s, to: a.ghostId })).toBe(false);
    expect(await verifySuccession({ ...s, toSig: s.fromSig })).toBe(false);
  });

  it('walks a verified chain back from the current Ghost ID', async () => {
    const [a, b, c] = await Promise.all([identity(), identity(), identity()]);
    const ab = await signSuccession(a, b, 1);
    const bc = await signSuccession(b, c, 2);
    expect(await previousGhostIds([ab, bc], c.ghostId)).toEqual([b.ghostId, a.ghostId]);
    expect(await previousGhostIds([ab, { ...bc, at: 3 }], c.ghostId)).toEqual([]);
  });
});

describe('moveVault', () => {
  it('re-seals documents and files under the new words, signs the succession and marks both vaults', async () => {
    const { blocks, kv, from, to, docs, oldDocs } = await setup();
    const report = await moveVault({ from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS } });
    expect(report.files).toBe(1);
    expect([...report.documents].sort()).toEqual(['chat:v1', 'notes:v1', 'settings:v1']);

    // a fresh store on the new ring reads everything from its own sealed snapshots
    const fresh = docs(to);
    expect(Object.values(await fresh.get<Notes>('notes:v1')).map((n) => n.title).sort()).toEqual(['Budget', 'Plan']);
    expect(await fresh.get<Record<string, unknown>>('settings:v1')).toEqual({ ui: { theme: 'dark' } });
    const files = await new VaultIndex(kv, to).list();
    expect(new TextDecoder().decode((await readFile(blocks, files[0]!.capString)).bytes)).toBe('passport scan');

    // the succession verifies and names the old and the new Ghost ID
    const [oldId, newId] = await Promise.all([from.identity(), to.identity()]);
    expect(report.succession).toMatchObject({ from: oldId.ghostId, to: newId.ghostId });
    expect(await verifySuccession(report.succession)).toBe(true);
    const target = await fresh.get<MoveDoc>(MOVE_DOC);
    expect(target.state).toBe('done');
    expect(await previousGhostIds(target.history, newId.ghostId)).toEqual([oldId.ghostId]);
    expect(moveStatus(await docs(from).get<MoveDoc>(MOVE_DOC))).toMatchObject({ kind: 'moved', ghostId: newId.ghostId });
    expect(moveStatus(target)).toEqual({ kind: 'normal' });
  });

  it('keeps what is written after the move out of reach of the old words', async () => {
    const { kv, from, to, docs, oldDocs } = await setup();
    await moveVault({ from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS } });
    await docs(to).change<Notes>('notes:v1', (d) => { d.c = { title: 'Written after the move' }; });
    const sealed = await to.sealDoc('notes:v1', new TextEncoder().encode('secret'));
    await expect(from.openDoc('notes:v1', sealed)).rejects.toThrow();
    expect(Object.keys(await docs(from).get<Notes>('notes:v1'))).not.toContain('c');
  });

  it('survives an interruption midway: the old vault is untouched and running again finishes the move', async () => {
    const { kv, from, to, docs, oldDocs } = await setup();
    let calls = 0;
    await expect(moveVault({
      from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS },
      onProgress: () => { calls += 1; if (calls === 2) throw new Error('power cut'); },
    })).rejects.toThrow('power cut');
    // half way: the new vault says it is incomplete, the old vault knows nothing about a move
    expect(moveStatus(await docs(to).get<MoveDoc>(MOVE_DOC))).toEqual({ kind: 'incomplete', fromKeyId: from.keyId });
    expect(moveStatus(await docs(from).get<MoveDoc>(MOVE_DOC))).toEqual({ kind: 'normal' });
    expect(Object.keys(await docs(from).get<Notes>('notes:v1')).sort()).toEqual(['a', 'b']);

    const report = await moveVault({ from, to, kv, docs: { from: docs(from), to: docs(to), ids: IDS } });
    expect(report.files).toBe(1);
    expect(Object.keys(await docs(to).get<Notes>('notes:v1')).sort()).toEqual(['a', 'b']);
    expect((await docs(to).get<MoveDoc>(MOVE_DOC)).history).toHaveLength(1);
    expect(moveStatus(await docs(from).get<MoveDoc>(MOVE_DOC)).kind).toBe('moved');
  });

  it('refuses to move a vault twice and to overwrite another vault', async () => {
    const { kv, from, to, docs, oldDocs } = await setup();
    await moveVault({ from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS } });
    const other = await KeyRing.fromRootMaterial(generateVaultRoot());
    await expect(moveVault({ from, to: other, kv, docs: { from: docs(from), to: docs(other), ids: IDS } })).rejects.toThrow(MoveError);
    const third = await KeyRing.fromRootMaterial(generateVaultRoot());
    await docs(third).change<MoveDoc>(MOVE_DOC, (d) => { d.state = 'copying'; d.fromKeyId = 'someone-else'; });
    await expect(moveVault({ from: to, to: third, kv, docs: { from: docs(to), to: docs(third), ids: IDS } })).rejects.toThrow('another vault');
  });

  it('carries the history forward on a second move', async () => {
    const { kv, from, to, docs, oldDocs } = await setup();
    await moveVault({ from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS } });
    const next = await KeyRing.fromRootMaterial(generateVaultRoot());
    await moveVault({ from: to, to: next, kv, docs: { from: docs(to), to: docs(next), ids: IDS } });
    const [a, b, c] = await Promise.all([from.identity(), to.identity(), next.identity()]);
    expect(await previousGhostIds((await docs(next).get<MoveDoc>(MOVE_DOC)).history, c.ghostId)).toEqual([b.ghostId, a.ghostId]);
    expect(Object.keys(await docs(next).get<Notes>('notes:v1')).sort()).toEqual(['a', 'b']);
  });

  it('re-signs instead of committing a stored succession that does not verify', async () => {
    const { kv, from, to, docs, oldDocs } = await setup();
    const [oldId, newId] = await Promise.all([from.identity(), to.identity()]);
    const forged = { v: 1 as const, from: oldId.ghostId, to: newId.ghostId, at: 123, fromSig: 'aaaa', toSig: 'aaaa' };
    await docs(to).change<MoveDoc>(MOVE_DOC, (d) => {
      d.state = 'copying'; d.fromKeyId = from.keyId; d.history = [forged];
    });
    const report = await moveVault({ from, to, kv, docs: { from: oldDocs, to: docs(to), ids: IDS } });
    expect(report.succession).not.toEqual(forged);
    expect(await verifySuccession(report.succession)).toBe(true);
    const target = await docs(to).get<MoveDoc>(MOVE_DOC);
    expect(target.history).toEqual([report.succession]);
    expect((await docs(from).get<MoveDoc>(MOVE_DOC)).movedTo?.succession).toEqual(report.succession);
  });
});
