import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import * as Automerge from '@automerge/automerge';
import { DocStore, KeyRing, MemoryBlockstore, MemorySnapshotStore, type VaultEntry } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { createApiServer } from '../api.js';
import { NodeMemory, type Embedder } from '../memory.js';

/** Deterministic unit vectors from words, so related texts score high and unrelated ones low. */
const fake: Embedder = {
  async embed(texts, kind) {
    return texts.map((t) => {
      const v = new Float32Array(384);
      for (const w of t.replace(/^(query|passage): /, '').toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 7; for (let i = 0; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) >>> 0;
        v[h % 384] = (v[h % 384] ?? 0) + 1;
      }
      const n = Math.hypot(...v) || 1;
      void kind;
      return v.map((x) => x / n);
    });
  },
};

type Notes = Record<string, { title: string; body: string; created: number; updated: number }>;
let node: GhostNode;
let api: Server;
let apiUrl = '';
const TOKEN = 'memory-token';
const files: VaultEntry[] = [];

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  node = await GhostNode.create({ listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore() });
  api = createApiServer(node, TOKEN, {});
  apiUrl = `http://127.0.0.1:${await listen(api)}`;
});
afterAll(async () => { api.close(); await node.stop(); });

describe('memory on the node', () => {
  it('indexes notes, threads and text files from the vault documents, searches, persists and reloads', async () => {
    const keys = await KeyRing.fromRootMaterial(new Uint8Array(32).fill(5));
    const blocks = new MemoryBlockstore();
    const docs = new DocStore({ automerge: Automerge, blocks, keys, heads: new MemorySnapshotStore() });
    const store = new MemorySnapshotStore();
    await docs.change<Notes>('notes:v1', (d) => { d.n1 = { title: 'Lease', body: 'The studio lease in Lisbon runs until June 2027.', created: 1, updated: 2 }; });
    await docs.change<{ threads: Record<string, unknown>; projects: Record<string, unknown> }>('chat:v1', (d) => {
      d.threads = { t1: { title: 'Dentist', created: 1, updated: 3, entries: [{ id: 'e1', role: 'user', text: 'dentist on 12 November with Dr Oliveira', at: 3 }] } };
      d.projects = {};
    });
    const put = await node.drive.putFile(new TextEncoder().encode('Parking: bay 17 in the underground garage.'), { name: 'parking.txt', mime: 'text/plain' });
    files.push({ cid: put.cap.cid, capString: put.capString, name: 'parking.txt', mime: 'text/plain', size: 42, chunks: 1, created: 4 });

    const memory = new NodeMemory({ keys, docs, reader: node.reader, listFiles: async () => files, store, embedder: fake, settleMs: 50 });
    await memory.start();
    await wait(150);
    await memory.reindex();
    expect(memory.stats.sources).toBe(3);
    expect(memory.stats.passages).toBeGreaterThanOrEqual(3);

    const lease = await memory.search('lease lisbon june', 3, 0.1);
    expect(lease[0]?.chunk.ref).toBe('note:n1');
    const parking = await memory.search('parking garage bay', 3, 0.1);
    expect(parking[0]?.chunk.ref).toBe(`file:${put.cap.cid}`);

    // A change re-embeds only that source; the index is sealed and comes back in a fresh NodeMemory.
    await docs.change<Notes>('notes:v1', (d) => { d.n1!.body = 'The studio lease in Lisbon runs until June 2028.'; });
    await wait(150);
    await memory.reindex();
    expect((await memory.search('lease lisbon june', 1, 0.1))[0]?.chunk.text).toContain('2028');
    await memory.stop();
    expect(store.files.size).toBe(1);
    const again = new NodeMemory({ keys, docs, reader: node.reader, listFiles: async () => files, store, embedder: fake, settleMs: 50 });
    await again.start();
    expect(again.stats.passages).toBe(memory.stats.passages);
    await again.stop();

    // The API serves the search and the status, and says plainly when memory is off.
    node.memory = again;
    const res = await fetch(`${apiUrl}/v1/search`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'dentist november', k: 2, minScore: 0.1 }) });
    const body = (await res.json()) as { hits: { kind: string; ref: string; title: string }[] };
    expect(body.hits[0]).toMatchObject({ kind: 'thread', ref: 'thread:t1', title: 'Dentist' });
    const status = (await (await fetch(`${apiUrl}/v1/memory`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as { on: boolean; passages: number };
    expect(status.on).toBe(true);
    expect(status.passages).toBeGreaterThan(0);
    node.memory = null;
    const off = await fetch(`${apiUrl}/v1/search`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'x' }) });
    expect(off.status).toBe(503);
  }, 30_000);
});
