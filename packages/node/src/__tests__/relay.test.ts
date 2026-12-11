import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { RELAY_HOP_PROTOCOL, formatProbe, probePeer } from '../probe.js';
import { initRepo, publicAnnounce } from '../repo.js';

const nodes: GhostNode[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function spawn(announce?: string[]): Promise<GhostNode> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'],
    ...(announce ? { announce } : {}),
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(),
  });
  nodes.push(node);
  return node;
}

describe('public relay', () => {
  it('announces the configured public addresses next to the detected ones', async () => {
    const pub = '/dns4/relay.example.com/tcp/443/tls/ws';
    const node = await spawn([pub]);
    expect(node.addresses.some((a) => a.startsWith(pub))).toBe(true);
    expect(node.addresses.some((a) => a.includes('/ip4/127.0.0.1/'))).toBe(true);
    // What strangers learn (identify, DHT) carries no loopback or private address.
    expect(node.announcedAddresses.some((a) => a.startsWith(pub))).toBe(true);
    expect(node.announcedAddresses.some((a) => a.includes('/ip4/127.0.0.1/'))).toBe(false);
    // The identity record other peers fetch carries the public address and not the loopback ones.
    const reach = (await node.identityRecord()).reach ?? [];
    expect(reach.some((a) => a.startsWith(pub))).toBe(true);
    expect(reach.some((a) => a.includes('/127.0.0.1/'))).toBe(false);
  });

  it('`check` sees relay hop, the Ghostdrive DHT, block exchange and the announced addresses over WebSockets', async () => {
    const pub = '/dns4/relay.example.com/tcp/443/tls/ws';
    const node = await spawn([pub]);
    const ws = node.addresses.find((a) => a.includes('/ws/p2p/')) as string;
    const report = await probePeer(ws);
    expect(report.peerId).toBe(node.peerId);
    expect(report.rttMs).toBeGreaterThanOrEqual(0);
    expect(report.protocols).toContain(RELAY_HOP_PROTOCOL);
    expect(report.relay).toBe(true);
    expect(report.dht).toBe(true);
    expect(report.blocks).toBe(true);
    expect(report.rendezvous).toBe(true);
    expect(report.announced.some((a) => a.startsWith(pub))).toBe(true);
    // A plain ws address is fine on a LAN but not for browser clients: the report says so and is not "ok".
    expect(report.secureWebSocket).toBe(false);
    expect(report.ok).toBe(false);
    expect(formatProbe(report)).toContain('NOT OK');
    // The same facts through a secure address are what a public relay must show.
    const secure = { ...report, addr: `${pub}/p2p/${node.peerId}`, secureWebSocket: true, ok: true };
    expect(formatProbe(secure)).toContain('OK: this node can serve as a public relay');
  });

  it('`check` refuses an address without a peer id and fails cleanly on a dead one', async () => {
    await expect(probePeer('/ip4/127.0.0.1/tcp/1/ws')).rejects.toThrow(/peer id/);
    await expect(probePeer('/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWR3hZkfKBkVMG1gH5jJ4zdAhGoc63uEs2JfWzyuEe2hTQ', { timeoutMs: 3000 })).rejects.toThrow();
  });

  it('`check` on a dead address leaves no unhandled rejection behind', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (err: unknown): void => { seen.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      // The dial is refused at once; the identify wait would only time out 300 ms later, after probePeer
      // has already thrown, and that orphaned rejection used to crash the process then.
      await expect(probePeer('/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWR3hZkfKBkVMG1gH5jJ4zdAhGoc63uEs2JfWzyuEe2hTQ', { timeoutMs: 300 })).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 600));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('`init --public <host>` writes the announce list and turns mDNS off', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-relay-'));
    dirs.push(dir);
    const announce = publicAnnounce('Relay.Example.com', 4369);
    expect(announce).toEqual(['/dns4/relay.example.com/tcp/443/tls/ws', '/dns4/relay.example.com/tcp/4369']);
    expect(() => publicAnnounce('203.0.113.7', 4369)).toThrow(/DNS name/);
    expect(() => publicAnnounce('not a host', 4369)).toThrow(/DNS name/);
    const repo = await initRepo(dir, { announce, mdns: false });
    const written = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')) as { announce: string[]; mdns: boolean };
    expect(written.announce).toEqual(announce);
    expect(written.mdns).toBe(false);
    expect(repo.config.announce).toEqual(announce);
  });
});
