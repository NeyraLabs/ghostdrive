import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lpStream } from '@libp2p/utils';
import { Drive, KeyRing, MemoryBlockstore, readFile, bytesEqual } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { BLOCK_PROTOCOL, BlockExchange, BlockStatus, MAX_WANT, NetworkBlockstore } from '@ghostdrive/swarm';
import { FsBlockstore } from '../fsBlockstore.js';
import { initRepo, openRepo } from '../repo.js';

const nodes: GhostNode[] = [];

async function spawn(): Promise<GhostNode> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'],
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(),
  });
  nodes.push(node);
  return node;
}

async function link(a: GhostNode, b: GhostNode): Promise<void> {
  await a.dial(b.addresses[0] as string);
}

afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
});

describe('swarm block exchange', () => {
  it('a peer reads a file it has never seen, using only the read capability', async () => {
    const a = await spawn();
    const b = await spawn();
    await link(b, a);
    const data = new Uint8Array(randomBytes(900_000));
    const put = await a.drive.putFile(data, { name: 'dataset.bin' });
    const got = await readFile(b.network, put.capString);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(got.manifest.name).toBe('dataset.bin');
    expect(b.exchange.stats.fetched).toBe(put.manifest.chunks.length + 1);
    expect(a.exchange.stats.served).toBe(put.manifest.chunks.length + 1);
  });

  it('readers become seeders: a third peer gets the file from the reader, not the origin', async () => {
    const a = await spawn();
    const b = await spawn();
    const c = await spawn();
    await link(b, a);
    const data = new Uint8Array(randomBytes(400_000));
    const put = await a.drive.putFile(data);
    await readFile(b.network, put.cap);
    await a.stop();
    await link(c, b);
    const got = await readFile(c.network, put.cap);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(b.exchange.stats.served).toBeGreaterThan(0);
  });

  it('finds a provider it is not connected to through the DHT', async () => {
    const a = await spawn();
    const hub = await spawn();
    const d = await spawn();
    await link(a, hub);
    await link(d, hub);
    // give identify + DHT routing tables a moment to settle
    await new Promise((r) => setTimeout(r, 1500));
    const data = new Uint8Array(randomBytes(300_000));
    const put = await a.drive.putFile(data);
    await a.network.reprovideAll();
    await new Promise((r) => setTimeout(r, 1500));
    const got = await readFile(d.network, put.cap);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(hub.exchange.stats.served).toBe(0); // hub never had the blocks
    expect(a.exchange.stats.served).toBeGreaterThan(0);
  });

  it('rejects a peer that serves wrong bytes', async () => {
    const liar = await spawn();
    const victim = await spawn();
    await liar.exchange.stop();
    await liar.libp2p.handle(BLOCK_PROTOCOL, async (stream) => {
      const lp = lpStream(stream);
      await lp.read();
      await lp.write(Uint8Array.of(BlockStatus.Found, 1, 2, 3, 4));
      await stream.close();
    });
    await link(victim, liar);
    const honest = await spawn();
    const put = await honest.drive.putFile(new Uint8Array(randomBytes(1000)));
    const cid = put.cap.cid;
    const got = await victim.exchange.fetchFrom(liar.libp2p.peerId, cid, 5000);
    expect(got).toBeUndefined();
    expect(victim.exchange.stats.rejected).toBe(1);
  });

  it('pipelines: a file of many blocks is fetched with want-lists, far fewer streams than blocks', async () => {
    const a = await spawn();
    const b = await spawn();
    await link(b, a);
    const data = new Uint8Array(randomBytes(10 * 1024 * 1024));
    const put = await a.drive.putFile(data);
    const blocks = put.manifest.chunks.length + 1 + (put.manifest.lists?.length ?? 0);
    expect(blocks).toBeGreaterThan(MAX_WANT / 2);
    const got = await readFile(b.network, put.cap);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(b.exchange.stats.fetched).toBe(blocks);
    // One stream per want-list of up to MAX_WANT blocks, plus the manifest and chunk-list reads that come first.
    expect(b.exchange.stats.requests).toBeLessThan(blocks / 4);
  });

  it('still reads from a peer that only speaks the one-block-per-stream protocol', async () => {
    const a = await spawn();
    // Replace a's exchange with one that serves only the old protocol.
    await a.exchange.stop();
    const old = new BlockExchange(a.libp2p, a.local, { protocols: [BLOCK_PROTOCOL] });
    await old.start();
    const b = await spawn();
    await link(b, a);
    const data = new Uint8Array(randomBytes(1_200_000));
    const put = await a.drive.putFile(data);
    const got = await readFile(b.network, put.cap);
    expect(bytesEqual(got.bytes, data)).toBe(true);
    expect(old.stats.served).toBe(put.manifest.chunks.length + 1);
    expect(b.exchange.stats.requests).toBe(put.manifest.chunks.length + 1);
    await old.stop();
  });

  it('tells the owner when the DHT took a provider record, fresh writes apart from re-announces', async () => {
    const a = await spawn();
    const hub = await spawn();
    await link(a, hub);
    await new Promise((r) => setTimeout(r, 1000));
    const heard: { cid: string; fresh: boolean }[] = [];
    const net = new NetworkBlockstore(a.libp2p, a.local, a.exchange, { onAnnounced: (cid, fresh) => heard.push({ cid, fresh }) });
    const put = await new Drive(net, await KeyRing.fromRootMaterial(new Uint8Array(randomBytes(32)))).putFile(new Uint8Array(randomBytes(300_000)));
    const blocks = put.manifest.chunks.length + 1;
    await expect.poll(() => heard.filter((h) => h.fresh).length, { timeout: 8000 }).toBe(blocks);
    await net.reprovideAll();
    await expect.poll(() => heard.filter((h) => !h.fresh).length, { timeout: 8000 }).toBeGreaterThanOrEqual(blocks);
  });

  it('tells the owner each block it serves, and to whom', async () => {
    const a = await spawn();
    await a.exchange.stop();
    const served: { peer: string; cid: string; bytes: number }[] = [];
    const ex = new BlockExchange(a.libp2p, a.local, { onServed: (peer, cid, bytes) => served.push({ peer, cid, bytes }) });
    await ex.start();
    const b = await spawn();
    await link(b, a);
    const put = await a.drive.putFile(new Uint8Array(randomBytes(600_000)));
    await readFile(b.network, put.cap);
    expect(served).toHaveLength(ex.stats.served);
    expect(served.length).toBe(put.manifest.chunks.length + 1);
    expect(new Set(served.map((s) => s.peer))).toEqual(new Set([b.libp2p.peerId.toString()]));
    expect(served.reduce((n, s) => n + s.bytes, 0)).toBe(ex.stats.servedBytes);
    await ex.stop();
  });
});

describe('node repository', () => {
  it('initializes, reopens with the same identity, and stores blocks on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ghostdrive-'));
    try {
      const repo = await initRepo(dir, { listen: ['/ip4/127.0.0.1/tcp/0'], mdns: false });
      await expect(initRepo(dir)).rejects.toThrow(/already initialized/);
      const n1 = await GhostNode.fromRepo(repo);
      const put = await n1.drive.putFile(new Uint8Array(randomBytes(200_000)), { name: 'a.bin' });
      const id1 = n1.peerId;
      await n1.stop();
      const n2 = await GhostNode.fromRepo(await openRepo(dir));
      nodes.push(n2);
      expect(n2.peerId).toBe(id1);
      const back = await readFile(n2.local, put.cap);
      expect(back.manifest.name).toBe('a.bin');
      const fs = new FsBlockstore(join(dir, 'blocks'));
      expect((await fs.stats()).blocks).toBe(put.manifest.chunks.length + 1);
      await expect(fs.get('../../etc/passwd')).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
});
});
