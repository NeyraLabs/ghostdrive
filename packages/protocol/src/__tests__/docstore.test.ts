import { describe, expect, it } from 'vitest';
import * as Automerge from '@automerge/automerge';
import { KeyRing, base64urlEncode } from '../crypto.js';
import { MemoryBlockstore } from '../blockstore.js';
import { MemorySnapshotStore } from '../localIndex.js';
import { DocStore, type DocHead } from '../docstore.js';

interface Note { title: string; body: string }
type Notes = Record<string, Note>;

const ring = (seed: number) => KeyRing.fromRootMaterial(new Uint8Array(32).fill(seed));
async function device(seed = 1, compactEvery = 32) {
  const blocks = new MemoryBlockstore();
  const heads = new MemorySnapshotStore();
  const keys = await ring(seed);
  return { blocks, heads, keys, store: new DocStore({ automerge: Automerge, blocks, keys, heads, compactEvery }) };
}
const text = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);

describe('DocStore', () => {
  it('an edit made from the text an editor last saw keeps what another device added meanwhile (changeAt)', async () => {
    const a = await device(3); const b = await device(3);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Plan', body: 'hello world' }; });
    await syncOnce(a, b);
    // A's editor holds "hello world" and the heads it came from
    const seen = Automerge.getHeads(await a.store.get<Notes>('notes:v1'));
    // B adds a word, and it reaches A while A's editor still shows the old text
    await b.store.change<Notes>('notes:v1', (d) => { Automerge.updateText(d, ['n1', 'body'], 'hello big world'); });
    await syncOnce(b, a);
    // A saves its own edit: from the text it saw, not from the merged text it never showed
    const saved = await a.store.changeAt<Notes>('notes:v1', seen, (d) => { Automerge.updateText(d, ['n1', 'body'], 'hello world!'); });
    expect((await a.store.get<Notes>('notes:v1')).n1!.body).toBe('hello big world!');
    // the next edit goes from A's own last save, so B's word still stays
    await a.store.changeAt<Notes>('notes:v1', saved.heads, (d) => { Automerge.updateText(d, ['n1', 'body'], 'hello world!!'); });
    expect((await a.store.get<Notes>('notes:v1')).n1!.body).toBe('hello big world!!');
    // with plain change (what the editor did before), B's word is lost
    const c = await device(4);
    await c.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'x', body: 'hello big world' }; });
    await c.store.change<Notes>('notes:v1', (d) => { Automerge.updateText(d, ['n1', 'body'], 'hello world!'); });
    expect((await c.store.get<Notes>('notes:v1')).n1!.body).toBe('hello world!');
  });

  it('a save whose head record could not be written is not applied, so trying again writes it once', async () => {
    const a = await device(3);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Plan', body: 'hello' }; });
    const seen = Automerge.getHeads(await a.store.get<Notes>('notes:v1'));
    const write = a.heads.write.bind(a.heads);
    let fail = true;
    a.heads.write = async (name: string, bytes: Uint8Array) => { if (fail) { fail = false; throw new Error('disk full'); } return write(name, bytes); };
    const edit = (d: Notes): void => { Automerge.updateText(d, ['n1', 'body'], 'hello world'); };
    await expect(a.store.changeAt<Notes>('notes:v1', seen, edit)).rejects.toThrow('disk full');
    expect((await a.store.get<Notes>('notes:v1')).n1!.body).toBe('hello');
    await a.store.changeAt<Notes>('notes:v1', seen, edit);
    expect((await a.store.get<Notes>('notes:v1')).n1!.body).toBe('hello world');
  });

  it('documents whose ids differ only in : vs _ get separate head records', async () => {
    const a = await device(7);
    await a.store.change<Notes>('a:b', (d) => { d.n1 = { title: 'colon', body: '' }; });
    await a.store.change<Notes>('a_b', (d) => { d.n1 = { title: 'underscore', body: '' }; });
    const reopened = new DocStore({ automerge: Automerge, blocks: a.blocks, keys: a.keys, heads: a.heads });
    expect((await reopened.get<Notes>('a:b')).n1?.title).toBe('colon');
    expect((await reopened.get<Notes>('a_b')).n1?.title).toBe('underscore');
  });

  it('a head record under the legacy sanitized name still loads, and its twin is not blocked by it', async () => {
    const a = await device(8);
    await a.store.change<Notes>('a:b', (d) => { d.n1 = { title: 'colon', body: '' }; });
    // Simulate a record written before the injective encoding: 'a:b' lived at the 'a_b' name.
    const [name] = [...a.heads.files.keys()];
    a.heads.files.set(name!.replace('%3A', '_'), a.heads.files.get(name!)!);
    a.heads.files.delete(name!);
    const reopened = new DocStore({ automerge: Automerge, blocks: a.blocks, keys: a.keys, heads: a.heads });
    expect((await reopened.get<Notes>('a:b')).n1?.title).toBe('colon');
    await reopened.change<Notes>('a_b', (d) => { d.n1 = { title: 'underscore', body: '' }; });
    const again = new DocStore({ automerge: Automerge, blocks: a.blocks, keys: a.keys, heads: a.heads });
    expect((await again.get<Notes>('a:b')).n1?.title).toBe('colon');
    expect((await again.get<Notes>('a_b')).n1?.title).toBe('underscore');
  });

  it('persists changes as encrypted blocks and reloads them', async () => {
    const a = await device();
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Groceries', body: 'milk' }; });
    await a.store.change<Notes>('notes:v1', (d) => { Automerge.updateText(d, ['n1', 'body'], 'milk, eggs'); });
    const reopened = new DocStore({ automerge: Automerge, blocks: a.blocks, keys: a.keys, heads: a.heads });
    expect((await reopened.get<Notes>('notes:v1')).n1).toEqual({ title: 'Groceries', body: 'milk, eggs' });
    for await (const cid of a.blocks.keys()) expect(text((await a.blocks.get(cid))!)).not.toContain('Groceries');
    for (const sealed of a.heads.files.values()) expect(text(sealed)).not.toContain(cid0(await a.store.head('notes:v1')));
  });

  it('two devices of one user converge after concurrent offline edits', async () => {
    const a = await device(2); const b = await device(2);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Plan', body: 'hello' }; });
    // B starts from A's state (as after a first sync), then both edit offline.
    await syncOnce(a, b);
    await a.store.change<Notes>('notes:v1', (d) => { Automerge.updateText(d, ['n1', 'body'], 'hello world'); });
    await b.store.change<Notes>('notes:v1', (d) => { Automerge.updateText(d, ['n1', 'body'], 'oh hello'); d.n2 = { title: 'B', body: '' }; });
    await syncOnce(a, b);
    await syncOnce(b, a);
    const da = await a.store.get<Notes>('notes:v1');
    const db = await b.store.get<Notes>('notes:v1');
    expect(da).toEqual(db);
    expect(da.n1?.body).toBe('oh hello world');
    expect(Object.keys(da).sort()).toEqual(['n1', 'n2']);
    // Nothing new on a second round.
    expect(await b.store.importRemote(await a.store.head('notes:v1'), a.blocks)).toBe(false);
  });

  it('another user cannot read the blocks', async () => {
    const a = await device(3); const stranger = await device(4);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'secret', body: '' }; });
    await expect(stranger.store.importRemote(await a.store.head('notes:v1'), a.blocks)).rejects.toThrow(/authentication failed/);
    expect(await stranger.store.get<Notes>('notes:v1')).toEqual({});
  });

  it('compaction keeps the state and starts a new snapshot', async () => {
    const a = await device(5, 3);
    for (let i = 0; i < 7; i++) await a.store.change<Notes>('notes:v1', (d) => { d[`n${i}`] = { title: `t${i}`, body: '' }; });
    const head = await a.store.head('notes:v1');
    expect(head.snapshot).toBeDefined();
    expect(head.changes.length).toBe(1);
    const reopened = new DocStore({ automerge: Automerge, blocks: a.blocks, keys: a.keys, heads: a.heads });
    expect(Object.keys(await reopened.get<Notes>('notes:v1')).length).toBe(7);
  });

  it('rejects a block whose bytes do not match its CID', async () => {
    const a = await device(6); const b = await device(6);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'x', body: '' }; });
    const head = await a.store.head('notes:v1', { inline: false });
    const cid = head.changes[0] as string;
    const forged = new MemoryBlockstore();
    const real = (await a.blocks.get(cid))!;
    real[real.length - 1] = (real[real.length - 1] as number) ^ 1;
    await forged.put(cid, real);
    await expect(b.store.importRemote(head, forged)).rejects.toThrow(/does not match its CID/);
    // A forged inline copy is never used: the block is fetched instead and checked the same way.
    const inlined = { ...head, inline: { [cid]: base64urlEncode(real) } };
    await expect(b.store.importRemote(inlined, forged)).rejects.toThrow(/does not match its CID/);
    expect(await b.store.importRemote(inlined, a.blocks)).toBe(true);
  });

  it('a merge with inline blocks does not wait behind another merge that is still fetching', async () => {
    const a = await device(9); const b = await device(9);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'x', body: '' }; });
    await b.store.importRemote(await a.store.head('notes:v1'), a.blocks);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1!.body = 'fast'; });
    // A presence blob carries no blocks: its merge fetches them over a slow network...
    let release!: () => void;
    const slow = { get: async (cid: string) => { await new Promise<void>((r) => { release = r; }); return a.blocks.get(cid); } } as unknown as MemoryBlockstore;
    const fetching = b.store.importRemote(await a.store.head('notes:v1', { inline: false }), slow);
    // ...while the direct frame with the same edit inline arrives and lands at once.
    expect(await b.store.importRemote(await a.store.head('notes:v1'), new MemoryBlockstore())).toBe(true);
    expect((await b.store.get<Notes>('notes:v1')).n1?.body).toBe('fast');
    release();
    expect(await fetching).toBe(false); // nothing left for it to add
  });

  it('carries the newest change blocks inline, so a device one edit behind needs no block fetch', async () => {
    const a = await device(8); const b = await device(8);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'x', body: '' }; });
    await b.store.importRemote(await a.store.head('notes:v1'), a.blocks);
    await a.store.change<Notes>('notes:v1', (d) => { d.n1!.body = 'one more'; });
    const head = await a.store.head('notes:v1');
    expect(Object.keys(head.inline ?? {})).toContain(head.changes[head.changes.length - 1]);
    expect(await b.store.importRemote(head, new MemoryBlockstore())).toBe(true); // nothing to fetch from
    expect((await b.store.get<Notes>('notes:v1')).n1?.body).toBe('one more');
  });

  it('refuses bad document ids and oversized remote heads', async () => {
    const a = await device(7);
    await expect(a.store.get('../x')).rejects.toThrow(/invalid document id/);
    const huge: DocHead = { docId: 'notes:v1', heads: ['00'], changes: Array.from({ length: 600 }, () => 'bafk') };
    await expect(a.store.importRemote(huge)).rejects.toThrow(/too many blocks/);
  });
});

function cid0(head: DocHead): string { return head.changes[0] ?? head.snapshot ?? ''; }

/** One direction of sync: `to` merges `from`'s head, fetching blocks from `from`'s store. */
async function syncOnce(from: { store: DocStore; blocks: MemoryBlockstore }, to: { store: DocStore; blocks: MemoryBlockstore }) {
  await to.store.importRemote(await from.store.head('notes:v1'), from.blocks);
}
