/**
 * Two follow-ups:
 *  - requests per block: striping a file over every connected peer sent most requests to peers that do not hold it.
 *    The block store now asks the peer that just served first.
 *  - inbound rate limit: libp2p counted every circuit through one relay as one host (5 per second), so a NAT'd node
 *    reached by several peers at once refused some. Relayed circuits are now counted per remote peer.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { MemoryBlockstore, readFile } from '@ghostdrive/protocol';
import { InboundRateLimiter } from '@ghostdrive/swarm';
import { GhostNode } from '../host.js';

const nodes: GhostNode[] = [];
afterAll(async () => { await Promise.all(nodes.map((n) => n.stop().catch(() => undefined))); });

async function waitFor<T>(get: () => T | undefined, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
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

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

async function publicRelay(): Promise<string> {
  const port = await freePort();
  const pub = await GhostNode.create({
    listen: [`/ip4/127.0.0.1/tcp/${port}/ws`], announce: [`/ip4/127.0.0.1/tcp/${port}/ws`], mdns: false,
    identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  nodes.push(pub);
  return `/ip4/127.0.0.1/tcp/${port}/ws/p2p/${pub.peerId}`;
}

async function behindNat(relayAddr: string): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: [], bootstrap: [relayAddr], relayListen: true, mdns: false, provide: false,
    identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
  });
  nodes.push(n);
  return n;
}

const circuitOf = (n: GhostNode): Promise<string> =>
  waitFor(() => n.libp2p.getMultiaddrs().map(String).find((m) => m.includes('/p2p-circuit/')));

describe('requests per block with unrelated peers connected', () => {
  it('asks the peer that is serving the file, not every connected peer', async () => {
    const relay = await publicRelay();
    const a = await behindNat(relay);
    const b = await behindNat(relay);
    const bystanders = await Promise.all(Array.from({ length: 10 }, () => behindNat(relay)));
    for (const n of [a, ...bystanders]) await b.dial(await circuitOf(n));
    expect(b.libp2p.getPeers().length).toBeGreaterThanOrEqual(11);

    const data = new Uint8Array(randomBytes(16 * 1024 * 1024));
    const put = await a.drive.putFile(data, { name: 'f.bin' });
    const before = b.exchange.stats.wanted;
    const got = await readFile(b.network, put.capString);
    expect(sha(got.bytes)).toBe(sha(data));

    const blocks = b.exchange.stats.fetched;
    const requests = b.exchange.stats.wanted - before;
    const ratio = requests / blocks;
    console.log(`[relay-followups] ${blocks} blocks, ${requests} block requests, ${ratio.toFixed(2)} per block`);
    expect(ratio).toBeLessThan(1.5);
  }, 180_000);
});

describe('inbound rate limit and relayed circuits', () => {
  it('lets many peers reach one NAT\'d node through the same relay at once', async () => {
    const relay = await publicRelay();
    const target = await behindNat(relay);
    const addr = await circuitOf(target);
    const callers = await Promise.all(Array.from({ length: 12 }, () => behindNat(relay)));
    const results = await Promise.allSettled(callers.map((c) => c.dial(addr)));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    console.log(`[relay-followups] ${ok} of ${callers.length} simultaneous relayed dials accepted`);
    expect(ok).toBe(callers.length);
  }, 120_000);

  it('still limits one source: per IP direct, per remote peer relayed', () => {
    let t = 0;
    const lim = new InboundRateLimiter(5, () => t);
    for (let i = 0; i < 5; i++) expect(lim.hit('peer:x')).toBe(false);
    expect(lim.hit('peer:x')).toBe(true);
    expect(lim.hit('peer:y')).toBe(false); // another peer through the same relay is not affected
    t = 1001;
    expect(lim.hit('peer:x')).toBe(false); // the window slides
  });
});
