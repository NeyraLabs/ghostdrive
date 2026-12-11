import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer, connect, type AddressInfo, type Server } from 'node:net';
import { once } from 'node:events';
import { lpStream } from '@libp2p/utils';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import * as Automerge from '@automerge/automerge';
import { DEVICES, DocStore, KeyRing, MESH_AUTH_PROTOCOL, REVOKED, MemoryBlockstore, MemorySnapshotStore, TUNNEL_PROTOCOL, revokeDevice, type MeshIdentityDoc } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { BackupMirror } from '../backup.js';
import { Mesh, MeshError, keepNodeDevice, registerNodeDevice } from '../mesh.js';

const nodes: GhostNode[] = [];
const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) s.close();
  await Promise.all(nodes.map((n) => n.mesh?.stop()));
  await Promise.all(nodes.map((n) => n.stop()));
});

/** A node of the vault `root`, its mesh reading `doc()` as the vault's identity document. */
async function device(root: Uint8Array, doc: () => Partial<MeshIdentityDoc>, services: Record<string, number> = {}, moved = false): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: root, blocks: new MemoryBlockstore(),
  });
  const mesh = new Mesh({ libp2p: n.libp2p, keys: n.keys, identity: async () => doc(), services: () => services, moved: async () => moved });
  await mesh.start();
  n.mesh = mesh;
  nodes.push(n);
  return n;
}

const addr = (n: GhostNode): string => n.addresses[0] as string;

async function until(cond: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}
const ma = (n: GhostNode): Multiaddr => multiaddr(addr(n));

async function echoServer(): Promise<number> {
  const s = createServer((sock) => sock.pipe(sock));
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  servers.push(s);
  return (s.address() as AddressInfo).port;
}

/** Sends `data` through 127.0.0.1:`port`, half-closes, and returns everything that came back. */
async function roundTrip(port: number, data: Buffer): Promise<Buffer> {
  const sock = connect({ host: '127.0.0.1', port });
  await once(sock, 'connect');
  const chunks: Buffer[] = [];
  sock.on('data', (c: Buffer) => chunks.push(c));
  sock.end(data);
  await once(sock, 'close');
  return Buffer.concat(chunks);
}

describe('Ghost Mesh', () => {
  it('lets two devices of one vault in, and keeps a node of another vault out in both directions', async () => {
    const root = new Uint8Array(randomBytes(32));
    const vault: Partial<MeshIdentityDoc> = {};
    const a = await device(root, () => vault);
    const b = await device(root, () => vault);
    const stranger = await device(new Uint8Array(randomBytes(32)), () => ({}));

    const conn = await a.mesh!.join(ma(b));
    expect(a.mesh!.isMesh(conn)).toBe(true);
    await a.libp2p.dial(ma(b)); // same connection
    expect(b.mesh!.peers().map((p) => p.peer)).toContain(a.peerId);

    await expect(stranger.mesh!.join(ma(b))).rejects.toThrow(/not one of this vault's devices/);
    await stranger.libp2p.dial(ma(a)).catch(() => undefined);
    await expect(a.mesh!.join(ma(stranger))).rejects.toThrow(MeshError);
    expect(b.mesh!.peers().map((p) => p.peer)).not.toContain(stranger.peerId);
    expect(a.mesh!.peers().map((p) => p.peer)).not.toContain(stranger.peerId);
  }, 30_000);

  it('refuses a forged proof from a peer that does not hold the mesh key', async () => {
    const root = new Uint8Array(randomBytes(32));
    const b = await device(root, () => ({}));
    const stranger = await device(new Uint8Array(randomBytes(32)), () => ({}));
    const conn = await stranger.libp2p.dial(ma(b));
    const stream = await conn.newStream(MESH_AUTH_PROTOCOL);
    const lp = lpStream(stream, { maxDataLength: 1024 });
    const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
    await lp.write(enc({ v: 1, epoch: 0, nonce: randomBytes(32).toString('hex') }));
    const challenge = JSON.parse(new TextDecoder().decode((await lp.read()).subarray())) as { nonce: string; mac: string };
    expect(challenge.mac).toMatch(/^[0-9a-f]{64}$/);
    await lp.write(enc({ mac: randomBytes(32).toString('hex') }));
    const done = JSON.parse(new TextDecoder().decode((await lp.read()).subarray())) as { error?: string };
    expect(done.error).toBe('proof');
    expect(b.mesh!.peers().map((p) => p.peer)).not.toContain(stranger.peerId);
  }, 30_000);

  it('tunnels bytes to an allowed local service for mesh devices only', async () => {
    const root = new Uint8Array(randomBytes(32));
    const echo = await echoServer();
    const server = await device(root, () => ({}), { echo });
    const laptop = await device(root, () => ({}));
    const stranger = await device(new Uint8Array(randomBytes(32)), () => ({}));

    const local = await laptop.mesh!.listen({ name: 'echo', remote: addr(server), local: 0 }, ma(server));
    await laptop.libp2p.dial(ma(server));
    const port = (local.address() as AddressInfo).port;
    expect((await roundTrip(port, Buffer.from('hello over the mesh'))).toString()).toBe('hello over the mesh');
    const big = randomBytes(2 * 1024 * 1024); // backpressure both ways
    expect((await roundTrip(port, big)).equals(big)).toBe(true);

    // a service the device did not allow
    await expect(laptop.mesh!.tunnel(ma(server), 'ssh')).rejects.toThrow(/no service "ssh"/);
    // a stranger cannot join, so it gets no tunnel
    await expect(stranger.mesh!.tunnel(ma(server), 'echo')).rejects.toThrow(MeshError);
    // and asking for the tunnel protocol without the proof is cut off
    const conn = await stranger.libp2p.dial(ma(server));
    const raw = await conn.newStream(TUNNEL_PROTOCOL);
    const lp = lpStream(raw, { maxDataLength: 1024 });
    await lp.write(new TextEncoder().encode(JSON.stringify({ v: 1, service: 'echo' })));
    const reply = JSON.parse(new TextDecoder().decode((await lp.read({ signal: AbortSignal.timeout(5000) })).subarray())) as { error?: string; ok?: boolean };
    expect(reply).toEqual({ error: 'not a mesh device' });
  }, 60_000);

  it('refuses a revoked device after the epoch moves on, and keeps the others in', async () => {
    const root = new Uint8Array(randomBytes(32));
    const vault: MeshIdentityDoc = { devices: {} };
    const echo = await echoServer();
    const node = await device(root, () => vault, { echo });
    // the lost laptop has not seen the revoke (its copy of the vault is old)
    const stale: MeshIdentityDoc = { devices: {} };
    const lost = await device(root, () => stale);
    const phone = await device(root, () => vault);
    vault.devices!['laptop'] = { name: 'MacBook', peerId: lost.peerId };
    vault.devices!['phone'] = { name: 'iPhone', peerId: phone.peerId };

    const before = await lost.mesh!.join(ma(node));
    expect(lost.mesh!.isMesh(before)).toBe(true);

    revokeDevice(vault, 'laptop', Date.now());
    expect(vault.meshEpoch).toBe(1);
    expect(REVOKED.get(vault, 'laptop')?.peerId).toBe(lost.peerId);
    expect(DEVICES.get(vault, 'laptop')).toBeUndefined();

    // the connection that proved itself before the revoke no longer gets a tunnel
    await expect(lost.mesh!.tunnel(ma(node), 'echo')).rejects.toThrow(/refused|epoch/);
    // even if it learns the new epoch, its peer id is refused
    stale.meshEpoch = 1;
    await expect(lost.mesh!.join(ma(node))).rejects.toThrow(/refused/);
    // a device that sees itself revoked stays out
    REVOKED.put(stale, 'laptop', REVOKED.get(vault, 'laptop')!);
    await expect(lost.mesh!.join(ma(node))).rejects.toThrow(/revoked/);
    // the phone joins at the new epoch and uses the service
    await phone.mesh!.join(ma(node));
    const s = await phone.mesh!.tunnel(ma(node), 'echo');
    await s.close();
  }, 60_000);

  it('runs hole punching (DCUtR) and can dial through relays', async () => {
    const n = await device(new Uint8Array(randomBytes(32)), () => ({}));
    const services = n.libp2p.services as Record<string, unknown>;
    expect(services.dcutr).toBeDefined();
    expect(n.libp2p.getProtocols()).toContain('/libp2p/dcutr');
    expect(n.libp2p.getProtocols()).toContain('/libp2p/circuit/relay/0.2.0/stop');
  }, 30_000);
});

describe('a vault moved to new words', () => {
  it('puts the devices on the new words in the mesh and leaves the old words outside', async () => {
    const oldRoot = new Uint8Array(randomBytes(32));
    const newRoot = new Uint8Array(randomBytes(32));
    const laptop = await device(newRoot, () => ({}));
    const server = await device(newRoot, () => ({}));
    // a device still on the old words that has not seen the move yet, and one that has
    const stale = await device(oldRoot, () => ({}));
    const informed = await device(oldRoot, () => ({}), {}, true);

    const conn = await laptop.mesh!.join(ma(server));
    expect(laptop.mesh!.isMesh(conn)).toBe(true);

    await expect(stale.mesh!.join(ma(server))).rejects.toThrow(/not one of this vault's devices/);
    await expect(server.mesh!.join(ma(stale))).rejects.toThrow(MeshError);
    await expect(informed.mesh!.join(ma(stale))).rejects.toThrow(/moved to new words/);
    // and the one that knows it moved does not answer for the old vault either
    await expect(stale.mesh!.join(ma(informed))).rejects.toThrow(/refused/);
    expect(server.mesh!.peers().map((p) => p.peer)).toEqual([laptop.peerId]);
  }, 30_000);
});

describe('vault sync after a revoke', () => {
  it('stops syncing with the revoked device and keeps syncing with the others', async () => {
    const root = new Uint8Array(randomBytes(32));
    const spawn = async () => {
      const n = await GhostNode.create({ listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: root, blocks: new MemoryBlockstore() });
      nodes.push(n);
      const b = new BackupMirror(n, new MemorySnapshotStore(), { discoverEveryMs: 3_600_000 });
      await b.start();
      return { n, b };
    };
    const home = await spawn();
    const lost = await spawn();
    const server = await spawn();
    for (const d of [lost, server]) await home.n.libp2p.dial(ma(d.n));
    type Notes = Record<string, { title: string }>;

    await home.b.docs.change<Notes>('notes:v1', (d) => { d.one = { title: 'before' }; });
    expect(await home.b.sync.exchange(lost.n.libp2p.peerId)).toBe(true);
    await until(async () => (await lost.b.docs.get<Notes>('notes:v1')).one?.title === 'before');

    await home.b.docs.change<MeshIdentityDoc>('identity:v1', (d) => {
      d.devices = { laptop: { name: 'MacBook', peerId: lost.n.peerId } };
      revokeDevice(d, 'laptop', Date.now());
    });
    await new Promise((r) => setTimeout(r, 50)); // the revoked list is read on change
    await home.b.docs.change<Notes>('notes:v1', (d) => { d.two = { title: 'after' }; });

    expect(await home.b.sync.exchange(lost.n.libp2p.peerId)).toBe(false);
    expect(await lost.b.sync.exchange(home.n.libp2p.peerId)).toBe(false); // home answers as it would a stranger
    expect(await home.b.sync.exchange(server.n.libp2p.peerId)).toBe(true);
    await until(async () => (await server.b.docs.get<Notes>('notes:v1')).two?.title === 'after');
    // by now the server has it; the revoked laptop still has not
    expect((await lost.b.docs.get<Notes>('notes:v1')).two).toBeUndefined();
    await Promise.all([home.b.stop(), lost.b.stop(), server.b.stop()]);
  }, 60_000);
});

describe('the node in the vault\u2019s device list', () => {
  it('puts its record back when a merge dropped it, and stays out once revoked', async () => {
    const keys = await KeyRing.fromRootMaterial(new Uint8Array(randomBytes(32)));
    const docs = new DocStore({ automerge: Automerge, blocks: new MemoryBlockstore(), keys, heads: new MemorySnapshotStore() });
    const n = await GhostNode.create({ listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore() });
    nodes.push(n);
    const node = { libp2p: n.libp2p, identity: await keys.identity() };
    const logs: string[] = [];
    const off = keepNodeDevice(docs, node, registerNodeDevice, (l) => logs.push(l));
    const mine = (d: MeshIdentityDoc): string | undefined => Object.entries(DEVICES.all(d)).find(([, r]) => r.peerId === n.peerId)?.[0];
    await until(async () => !!mine(await docs.get<MeshIdentityDoc>('identity:v1')));
    // the node's record is gone (an old app's merge dropped it, or it was removed): the node puts it back
    await docs.change<MeshIdentityDoc>('identity:v1', (d) => { const gone = mine(d); if (gone) DEVICES.remove(d, gone); DEVICES.put(d, 'phone', { name: 'iPhone' }); });
    await until(async () => !!mine(await docs.get<MeshIdentityDoc>('identity:v1')));
    expect(Object.keys(DEVICES.all(await docs.get<MeshIdentityDoc>('identity:v1')))).toContain('phone');
    // revoked: it does not come back, and says so once
    const id = mine(await docs.get<MeshIdentityDoc>('identity:v1'))!;
    await docs.change<MeshIdentityDoc>('identity:v1', (d) => { revokeDevice(d, id, Date.now()); });
    await new Promise((r) => setTimeout(r, 200));
    expect(mine(await docs.get<MeshIdentityDoc>('identity:v1'))).toBeUndefined();
    expect(logs.filter((l) => /revoked/.test(l))).toHaveLength(1);
    off();
  }, 30_000);
});

describe('Mesh.listen: listening again under a tunnel name replaces it', () => {
  const refused = (port: number): Promise<boolean> => new Promise((resolve) => {
    const sock = connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(false); });
    sock.once('error', () => resolve(true));
  });

  it('reusing the tunnel\'s own local port succeeds, and moving it closes the old port', async () => {
    const mesh = new Mesh({
      libp2p: { removeEventListener: () => undefined, unhandle: async () => undefined } as never,
      keys: {} as never, identity: async () => ({}),
    });
    const target = multiaddr('/ip4/127.0.0.1/tcp/9');
    const first = await mesh.listen({ name: 'echo', remote: 'x', local: 0 }, target);
    const port = (first.address() as AddressInfo).port;
    // Repointing the tunnel while keeping its local port used to fail with EADDRINUSE against itself.
    const replaced = await mesh.listen({ name: 'echo', remote: 'y', local: port }, target);
    expect(first.listening).toBe(false);
    expect(replaced.listening).toBe(true);
    expect(await refused(port)).toBe(false);
    // Moving the tunnel to another local port used to leave the old port forwarding as well.
    const moved = await mesh.listen({ name: 'echo', remote: 'y', local: 0 }, target);
    const movedPort = (moved.address() as AddressInfo).port;
    expect(replaced.listening).toBe(false);
    expect(await refused(port)).toBe(true);
    expect(await refused(movedPort)).toBe(false);
    await mesh.stop();
    expect(await refused(movedPort)).toBe(true);
  });
});
