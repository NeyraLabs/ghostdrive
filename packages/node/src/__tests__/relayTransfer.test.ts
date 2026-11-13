/**
 * Two nodes that can only meet through a public relay (no listen addresses of their own, a reservation on the relay)
 * move a large file over the relayed circuit. Live on relay.ghostdrive.com this failed three ways: the block
 * protocols refused limited connections, every request dialled a fresh circuit that was then torn down, and a
 * want-list answer overflowed the reader's buffer mid-stream.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { MemoryBlockstore, readFile } from '@ghostdrive/protocol';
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

describe('transfer through a public relay', () => {
  it('moves a 24 MB file between two relay-only nodes on one circuit, intact', async () => {
    // `announce` is what turns on the public relay limits (1 GiB / 30 min per circuit), as on relay.ghostdrive.com.
    const port = await freePort();
    const pub = await GhostNode.create({
      listen: [`/ip4/127.0.0.1/tcp/${port}/ws`], announce: [`/ip4/127.0.0.1/tcp/${port}/ws`], mdns: false,
      identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
    });
    nodes.push(pub);
    const relayAddr = `/ip4/127.0.0.1/tcp/${port}/ws/p2p/${pub.peerId}`;

    const behindNat = async (): Promise<GhostNode> => {
      const n = await GhostNode.create({
        listen: [], bootstrap: [relayAddr], relayListen: true, mdns: false, provide: false,
        identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
      });
      nodes.push(n);
      return n;
    };
    const a = await behindNat();
    const b = await behindNat();
    const circuit = await waitFor(() => a.libp2p.getMultiaddrs().map(String).find((m) => m.includes('/p2p-circuit/')));
    await b.dial(circuit);
    const toA = b.libp2p.getConnections(a.libp2p.peerId);
    expect(toA.length).toBe(1);
    expect(toA[0]?.limits).toBeDefined(); // relayed, not direct

    let closes = 0;
    b.libp2p.addEventListener('connection:close', (e) => { if (e.detail.remotePeer.equals(a.libp2p.peerId)) closes += 1; });

    const data = new Uint8Array(randomBytes(24 * 1024 * 1024));
    const put = await a.drive.putFile(data, { name: 'big.bin' });
    const got = await readFile(b.network, put.capString);

    expect(sha(got.bytes)).toBe(sha(data));
    // One circuit carried everything: no redials, no blocks served twice.
    expect(closes).toBe(0);
    expect(b.libp2p.getConnections(a.libp2p.peerId).length).toBe(1);
    expect(a.exchange.stats.served).toBe(b.exchange.stats.fetched);
  }, 120_000);
});
