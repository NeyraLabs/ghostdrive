/**
 * Edit-to-arrival latency of document sync between two devices that can only meet through a public relay, with the
 * tunnel's delay put back in: every byte between a device and the relay waits `oneWayMs` each way (a public relay
 * behind a Cloudflare tunnel has a 220–700 ms round trip; a device→relay→device hop crosses it twice).
 *
 * The regression test runs one delay and checks the median; `GD_SYNC_BENCH=1` runs several delays and prints p50/p95.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer, connect, type Server, type Socket } from 'node:net';
import * as Automerge from '@automerge/automerge';
import { DocStore, KeyRing, MemoryBlockstore, MemorySnapshotStore, type DocHead } from '@ghostdrive/protocol';
import { DocSync } from '@ghostdrive/swarm';
import { GhostNode } from '../host.js';

type Notes = Record<string, { body: string }>;
const stops: (() => Promise<unknown>)[] = [];
afterAll(async () => { for (const s of stops.reverse()) await s().catch(() => undefined); });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(get: () => Promise<T | undefined> | T | undefined, ms = 30_000, every = 5): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v as T;
    if (Date.now() > until) throw new Error('timed out');
    await sleep(every);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

/** A TCP proxy that holds every chunk `delay.oneWayMs` before passing it on, both ways, order kept (raise it only). */
async function delayProxy(target: number, delay: { oneWayMs: number }): Promise<{ port: number; server: Server }> {
  const port = await freePort();
  const relay = (from: Socket, to: Socket): void => {
    from.on('data', (chunk) => { setTimeout(() => { if (!to.destroyed) to.write(chunk); }, delay.oneWayMs); });
    from.on('close', () => { setTimeout(() => to.destroy(), delay.oneWayMs); });
    from.on('error', () => undefined);
  };
  const server = createServer((client) => {
    const upstream = connect(target, '127.0.0.1');
    relay(client, upstream);
    relay(upstream, client);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  return { port, server };
}

interface Device { node: GhostNode; store: DocStore; sync: DocSync }

async function pair(oneWayMs: number): Promise<{ a: Device; b: Device; delay: { oneWayMs: number } }> {
  const relayPort = await freePort();
  const delay = { oneWayMs };
  const proxy = await delayProxy(relayPort, delay);
  stops.push(() => new Promise((r) => proxy.server.close(() => r(undefined))));
  // Announced through the proxy, so circuits are built on the slow path; `announce` turns on the public limits.
  const pub = await GhostNode.create({
    listen: [`/ip4/127.0.0.1/tcp/${relayPort}/ws`], announce: [`/ip4/127.0.0.1/tcp/${proxy.port}/ws`], mdns: false,
    identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  stops.push(() => pub.stop());
  const relayAddr = `/ip4/127.0.0.1/tcp/${proxy.port}/ws/p2p/${pub.peerId}`;
  const keys = await KeyRing.fromRootMaterial(new Uint8Array(randomBytes(32)));

  const device = async (): Promise<Device> => {
    const blocks = new MemoryBlockstore();
    const node = await GhostNode.create({
      listen: [], bootstrap: [relayAddr], relayListen: true, mdns: false, provide: false,
      identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks,
    });
    stops.push(() => node.stop());
    const store = new DocStore({ automerge: Automerge, blocks, keys, heads: new MemorySnapshotStore() });
    const sync = new DocSync(node.libp2p, {
      keys,
      localHeads: async () => [await store.head('notes:v1')],
      onRemote: async (docs: readonly DocHead[]) => { for (const d of docs) await store.importRemote(d, node.network); },
      discoverEveryMs: 3_600_000, presenceEveryMs: 2_000,
    });
    stops.push(() => sync.stop());
    return { node, store, sync };
  };
  const a = await device();
  const b = await device();
  await waitFor(() => a.node.libp2p.getMultiaddrs().map(String).find((m) => m.includes('/p2p-circuit/')));
  await waitFor(() => b.node.libp2p.getMultiaddrs().map(String).find((m) => m.includes('/p2p-circuit/')));
  await a.sync.start();
  await b.sync.start();
  // They meet through the relay's rendezvous table; the first edit proves they are siblings.
  await a.store.change<Notes>('notes:v1', (d) => { d.k = { body: 'hello' }; });
  await a.sync.announce();
  await waitFor(async () => (await b.store.get<Notes>('notes:v1')).k?.body === 'hello' || undefined, 60_000, 50);
  expect(a.node.libp2p.getConnections(b.node.libp2p.peerId).every((c) => c.limits != null)).toBe(true); // relayed only
  return { a, b, delay };
}

/** Edits on `a`, each announced as a client does after a change; ms until `b` shows the edit. */
async function measure(a: Device, b: Device, edits: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < edits; i++) {
    const body = `edit ${i} ${Math.random()}`;
    const t0 = performance.now();
    await a.store.change<Notes>('notes:v1', (d) => { d.k = { body }; });
    void a.sync.announce();
    await waitFor(async () => (await b.store.get<Notes>('notes:v1')).k?.body === body || undefined, 30_000, 2);
    out.push(performance.now() - t0);
    await sleep(100);
  }
  return out;
}

const pct = (xs: number[], p: number): number => {
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN;
};

describe('document sync latency through a slow relay', () => {
  it('an edit reaches the other device in about one trip through the relay (250 ms round trip)', async () => {
    const { a, b } = await pair(62); // 4 × 62 ms ≈ 250 ms device-to-device round trip
    const ms = await measure(a, b, 10);
    const p50 = pct(ms, 50);
    console.log(`[sync] 62 ms/hop: p50 ${p50.toFixed(0)} ms, p95 ${pct(ms, 95).toFixed(0)} ms`);
    // One trip is 4 × 62 ms / 2 ≈ 124 ms; a new stream per edit (multistream-select) would add a round trip on top.
    expect(p50).toBeLessThan(300);
  }, 180_000);

  it('a stream that is slow to open is not cut short by the answer deadline', async () => {
    // 4 × 1100 ms: opening a stream takes longer than the 4 s a kept stream gets to answer. When that deadline also
    // counted the opening, the frame was aborted at 4 s and went again on a second new stream (more than 10 s).
    const { a, b, delay } = await pair(62);
    delay.oneWayMs = 1100;
    await sleep(500); // what was in flight at the old delay has landed
    (a.sync as unknown as { dropLink(id: string): void }).dropLink(b.node.libp2p.peerId.toString());
    const [ms] = await measure(a, b, 1);
    console.log(`[sync] 1100 ms/hop, fresh stream: ${ms!.toFixed(0)} ms`);
    expect(ms).toBeLessThan(9_000); // one open (≈ 4.4 s) and one trip (≈ 2.2 s)
  }, 240_000);

  it.runIf(process.env.GD_SYNC_BENCH === '1')('bench: p50/p95 over 20 edits at 250 and 500 ms round trips', async () => {
    for (const oneWay of [62, 125]) {
      const { a, b } = await pair(oneWay);
      const ms = await measure(a, b, 20);
      console.log(`[sync bench] ${oneWay * 4} ms RTT: p50 ${pct(ms, 50).toFixed(0)} ms, p95 ${pct(ms, 95).toFixed(0)} ms, max ${Math.max(...ms).toFixed(0)} ms`);
    }
  }, 600_000);
});
