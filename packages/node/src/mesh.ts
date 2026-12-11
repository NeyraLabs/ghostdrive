/**
 * Ghost Mesh on the node (protocol mesh.ts): the mutual proof that a connection's other end is one of the same
 * person's devices, and tunnels to local services for those devices only.
 *
 *   /ghostdrive/mesh-auth/1.0.0  run once per connection; a connection that passed is a mesh connection until it
 *                                closes. Peers refused: wrong or missing mesh key, another epoch, a revoked peer id.
 *   /ghostdrive/tunnel/1.0.0     a mesh connection asks for a service by name ("ollama"); the node forwards the
 *                                stream to the port that name is allowed on (127.0.0.1 only). Nothing is allowed
 *                                by default: `ghostdrive mesh allow ollama 11434`.
 *
 * On the asking side a tunnel is a local TCP port (`ghostdrive mesh tunnel add ollama --remote <peer> --local
 * 21434`): each connection to it becomes one tunnel stream over the authenticated connection to that device, so a
 * local tool can use another device's model at http://127.0.0.1:21434 without that device opening a port to the internet.
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { once } from 'node:events';
import type { Connection, Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { z } from 'zod';
import {
  DEVICES, MESH_AUTH_PROTOCOL, MESH_NONCE_BYTES, REVOKED, TUNNEL_PROTOCOL, meshProof, meshState, sameMac, signDeviceRecord,
  type DeviceRecord, type DocStore, type Identity, type KeyRing, type MeshIdentityDoc, type MeshState,
} from '@ghostdrive/protocol';

const MAX_FRAME = 1024;
const TIMEOUT_MS = 10_000;
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const NOT_MESH = 'not a mesh device';

export class MeshError extends Error {
  override readonly name = 'MeshError';
}

export interface MeshOptions {
  readonly libp2p: Libp2p;
  readonly keys: KeyRing;
  /** The vault's `identity:v1` document (epoch, revoked devices); null when this node holds no vault documents. */
  readonly identity: () => Promise<Partial<MeshIdentityDoc> | null>;
  /** Local services mesh devices may open a tunnel to: name → TCP port on 127.0.0.1. */
  readonly services?: () => Readonly<Record<string, number>>;
  /**
   * The vault this node opens was moved to new words (move:v1 says "moved"): its key is the old one, so the node
   * leaves the mesh until it is restored with the new words. Devices on the new words derive another mesh key and
   * never accept it anyway; this makes it say so instead of failing proofs.
   */
  readonly moved?: () => Promise<boolean>;
  readonly log?: (line: string) => void;
}

export interface TunnelSpec {
  readonly name: string;
  /** The other device: a multiaddr with /p2p/<peer id>, or a peer id the node already knows addresses for. */
  readonly remote: string;
  /** Local port to listen on (127.0.0.1). */
  readonly local: number;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'hex'));
const nonceHex = z.string().regex(new RegExp(`^[0-9a-f]{${MESH_NONCE_BYTES * 2}}$`));
const macHex = z.string().regex(/^[0-9a-f]{64}$/);
const helloSchema = z.object({ v: z.literal(1), epoch: z.number().int().min(0), nonce: nonceHex });
const challengeSchema = z.union([z.object({ nonce: nonceHex, mac: macHex }), z.object({ error: z.string().max(200), epoch: z.number().int().optional() })]);
const proofSchema = z.object({ mac: macHex });
const doneSchema = z.union([z.object({ ok: z.literal(true) }), z.object({ error: z.string().max(200) })]);
const tunnelAsk = z.object({ v: z.literal(1), service: z.string().regex(SERVICE_NAME) });
const tunnelReply = z.union([z.object({ ok: z.literal(true) }), z.object({ error: z.string().max(200) })]);

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const dec = <T>(schema: z.ZodType<T>, b: { subarray(): Uint8Array }): T => schema.parse(JSON.parse(new TextDecoder().decode(b.subarray())));

export class Mesh {
  /** Connections that passed the proof, by connection id. */
  private readonly trusted = new Map<string, { peer: string; epoch: number; at: number }>();
  /** Tunnel listeners by tunnel name, so listening again under a name replaces its old listener. */
  private readonly servers = new Map<string, Server>();
  private readonly log: (line: string) => void;
  private readonly onClose = (e: CustomEvent<Connection>): void => { this.trusted.delete(e.detail.id); };

  constructor(private readonly o: MeshOptions) {
    this.log = o.log ?? (() => undefined);
  }

  async start(): Promise<void> {
    this.o.libp2p.addEventListener('connection:close', this.onClose);
    await this.o.libp2p.handle(MESH_AUTH_PROTOCOL, (stream, connection) => { void this.answer(stream, connection); }, { maxInboundStreams: 8, runOnLimitedConnection: true });
    await this.o.libp2p.handle(TUNNEL_PROTOCOL, (stream, connection) => { void this.serveTunnel(stream, connection); }, { maxInboundStreams: 64, runOnLimitedConnection: true });
  }

  async stop(): Promise<void> {
    this.o.libp2p.removeEventListener('connection:close', this.onClose);
    await this.o.libp2p.unhandle(MESH_AUTH_PROTOCOL).catch(() => undefined);
    await this.o.libp2p.unhandle(TUNNEL_PROTOCOL).catch(() => undefined);
    for (const s of this.servers.values()) s.close();
    this.servers.clear();
  }

  /** True when this connection's other end proved it is one of the vault's devices. */
  isMesh(connection: Connection): boolean {
    return connection.status === 'open' && this.trusted.has(connection.id);
  }

  /**
   * A mesh connection is checked again against the vault's current state before each service request: a revoke or
   * a new epoch after the proof ends that connection's place in the mesh (it must prove itself again).
   */
  private async stillMesh(connection: Connection): Promise<boolean> {
    const t = this.trusted.get(connection.id);
    if (!t || connection.status !== 'open') return false;
    const s = await this.state();
    if (this.selfRevoked(s) || s.revokedPeers.has(t.peer) || s.epoch !== t.epoch) { this.trusted.delete(connection.id); return false; }
    return true;
  }

  /** The devices connected over the mesh right now. */
  peers(): { peer: string; epoch: number; since: number }[] {
    return [...this.trusted.values()].map((t) => ({ peer: t.peer, epoch: t.epoch, since: t.at }));
  }

  private async state(): Promise<MeshState & { readonly moved: boolean }> {
    const [doc, moved] = await Promise.all([this.o.identity(), this.o.moved?.() ?? Promise.resolve(false)]);
    return { ...meshState(doc), moved };
  }

  /** This node's own peer id was revoked, or its vault moved to new words: it takes no part in the mesh. */
  private selfRevoked(s: MeshState & { readonly moved: boolean }): boolean {
    return s.moved || s.revokedPeers.has(this.o.libp2p.peerId.toString());
  }

  /** Responder side of the proof. */
  private async answer(stream: Stream, connection: Connection): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const remote = connection.remotePeer.toString();
    const me = this.o.libp2p.peerId.toString();
    try {
      const hello = dec(helloSchema, await lp.read({ signal }));
      const s = await this.state();
      if (this.selfRevoked(s) || s.revokedPeers.has(remote)) { await lp.write(enc({ error: 'refused' }), { signal }); await stream.close(); return; }
      // the peer has proved nothing yet: say the epochs differ, never which one this vault is at
      if (hello.epoch !== s.epoch) { await lp.write(enc({ error: 'epoch' }), { signal }); await stream.close(); return; }
      const key = await this.o.keys.meshKey(s.epoch);
      const nI = unhex(hello.nonce);
      const nR = new Uint8Array(randomBytes(MESH_NONCE_BYTES));
      await lp.write(enc({ nonce: hex(nR), mac: hex(await meshProof(key, 'resp', me, remote, s.epoch, nI, nR)) }), { signal });
      const proof = dec(proofSchema, await lp.read({ signal }));
      const expected = await meshProof(key, 'init', remote, me, s.epoch, nI, nR);
      if (!sameMac(unhex(proof.mac), expected)) {
        await lp.write(enc({ error: 'proof' }), { signal });
        await stream.close();
        this.log(`mesh: ${remote} failed the proof`);
        return;
      }
      this.trusted.set(connection.id, { peer: remote, epoch: s.epoch, at: Date.now() });
      await lp.write(enc({ ok: true }), { signal });
      await stream.close();
      this.log(`mesh: ${remote} joined (epoch ${s.epoch})`);
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Initiator side: dials the device (or reuses an open connection), proves this node is one of the vault's
   * devices and checks that the other end is too. Resolves to the authenticated connection.
   */
  async join(target: PeerId | Multiaddr): Promise<Connection> {
    const connection = await this.o.libp2p.dial(target, { signal: AbortSignal.timeout(TIMEOUT_MS * 2) });
    if (await this.stillMesh(connection)) return connection;
    const s = await this.state();
    const remote = connection.remotePeer.toString();
    const me = this.o.libp2p.peerId.toString();
    if (s.moved) throw new MeshError('this vault moved to new words; restore this node with them (`ghostdrive init --restore --replace`)');
    if (this.selfRevoked(s)) throw new MeshError('this device was revoked from the mesh');
    if (s.revokedPeers.has(remote)) throw new MeshError(`${remote} is a revoked device`);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const stream = await connection.newStream(MESH_AUTH_PROTOCOL, { signal, runOnLimitedConnection: true });
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      const key = await this.o.keys.meshKey(s.epoch);
      const nI = new Uint8Array(randomBytes(MESH_NONCE_BYTES));
      await lp.write(enc({ v: 1, epoch: s.epoch, nonce: hex(nI) }), { signal });
      const challenge = dec(challengeSchema, await lp.read({ signal }));
      if ('error' in challenge) {
        throw new MeshError(challenge.error === 'epoch'
          ? `mesh epoch differs: this device is at ${s.epoch}, ${remote} is not (sync the vault, then try again)`
          : `${remote} refused: ${challenge.error}`);
      }
      const nR = unhex(challenge.nonce);
      const expected = await meshProof(key, 'resp', remote, me, s.epoch, nI, nR);
      if (!sameMac(unhex(challenge.mac), expected)) throw new MeshError(`${remote} is not one of this vault's devices`);
      await lp.write(enc({ mac: hex(await meshProof(key, 'init', me, remote, s.epoch, nI, nR)) }), { signal });
      const done = dec(doneSchema, await lp.read({ signal }));
      if ('error' in done) throw new MeshError(`${remote} refused this device: ${done.error}`);
      await stream.close().catch(() => undefined);
      this.trusted.set(connection.id, { peer: remote, epoch: s.epoch, at: Date.now() });
      return connection;
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
      throw err instanceof MeshError ? err : new MeshError(`mesh proof with ${remote} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Serves a tunnel request from a mesh connection. */
  private async serveTunnel(stream: Stream, connection: Connection): Promise<void> {
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      if (!(await this.stillMesh(connection))) {
        await lp.write(enc({ error: NOT_MESH }), { signal });
        await stream.close();
        return;
      }
      const ask = dec(tunnelAsk, await lp.read({ signal }));
      // own entries only: "constructor" or "toString" must not reach Object.prototype
      const services = this.o.services?.() ?? {};
      const port = Object.hasOwn(services, ask.service) ? services[ask.service] : undefined;
      if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) { await lp.write(enc({ error: `no service "${ask.service}" on this device` }), { signal }); await stream.close(); return; }
      if (!port) { await lp.write(enc({ error: `no service "${ask.service}" on this device` }), { signal }); await stream.close(); return; }
      const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
      try { await once(socket, 'connect', { signal }); } catch (err) {
        socket.destroy();
        await lp.write(enc({ error: `${ask.service} is not running on this device` }), { signal });
        await stream.close();
        this.log(`mesh: tunnel ${ask.service}: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      await lp.write(enc({ ok: true }), { signal });
      await pipe(lp.unwrap(), socket);
    } catch (err) {
      stream.abort(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Opens one tunnel stream to `service` on the device behind `target`. */
  async tunnel(target: PeerId | Multiaddr, service: string, retry = true): Promise<Stream> {
    if (!SERVICE_NAME.test(service)) throw new MeshError(`not a service name: ${service}`);
    const connection = await this.join(target);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const stream = await connection.newStream(TUNNEL_PROTOCOL, { signal, runOnLimitedConnection: true });
    const lp = lpStream(stream, { maxDataLength: MAX_FRAME });
    try {
      await lp.write(enc({ v: 1, service }), { signal });
      const reply = dec(tunnelReply, await lp.read({ signal }));
      if ('error' in reply) {
        await stream.close().catch(() => undefined);
        // the other device no longer counts this connection (a revoke or a new epoch since): prove again, once
        if (reply.error === NOT_MESH && retry) { this.trusted.delete(connection.id); return await this.tunnel(target, service, false); }
        throw new MeshError(reply.error);
      }
      return lp.unwrap();
    } catch (err) {
      if (err instanceof MeshError) throw err;
      stream.abort(err instanceof Error ? err : new Error(String(err)));
      throw new MeshError(`tunnel to ${service} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Listens on 127.0.0.1:`local`; every connection there becomes a tunnel to `name` on the remote device.
   * Listening again under a name that already has a tunnel replaces that tunnel: the old listener is
   * closed (so repointing a tunnel at another device, or moving it to another local port, does not leave
   * the old port forwarding, and reusing its own port does not fail with EADDRINUSE against itself).
   */
  async listen(spec: TunnelSpec, target: PeerId | Multiaddr): Promise<Server> {
    const open = async (): Promise<Server> => {
      // half-open: a client that has sent everything and closed its side still gets the whole answer
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        void this.tunnel(target, spec.name).then((stream) => pipe(stream, socket), (err: unknown) => {
          this.log(`mesh: tunnel ${spec.name}: ${err instanceof Error ? err.message : String(err)}`);
          socket.destroy();
        });
      });
      server.listen(spec.local, '127.0.0.1');
      await once(server, 'listening');
      return server;
    };
    const previous = this.servers.get(spec.name);
    let server: Server;
    try {
      server = await open();
    } catch (err) {
      // The port is this tunnel's own old listener: close it and bind again. Any other failure
      // (another program holds the port) leaves the running tunnel as it was.
      if (!previous || (err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      previous.close();
      server = await open();
    }
    if (previous && previous.listening) previous.close();
    this.servers.set(spec.name, server);
    return server;
  }
}

/** Copies bytes both ways between a libp2p stream and a TCP socket, with backpressure, until both ends close. */
export async function pipe(stream: Stream, socket: Socket): Promise<void> {
  socket.on('data', (buf: Buffer) => {
    try {
      if (!stream.send(buf)) { socket.pause(); stream.onDrain().then(() => socket.resume(), () => socket.destroy()); }
    } catch { socket.destroy(); }
  });
  let ended = false;
  const closeWrite = (): void => { if (!ended) { ended = true; void stream.close().catch(() => undefined); } };
  socket.on('end', closeWrite);
  socket.on('error', (err) => { ended = true; stream.abort(err); });
  // destroyed without an end (the local program quit): stop sending, let what is in flight arrive
  socket.on('close', closeWrite);
  try {
    for await (const chunk of stream) {
      if (socket.destroyed) break;
      if (!socket.write(chunk.subarray())) await once(socket, 'drain');
    }
    socket.end();
  } catch {
    socket.destroy();
  }
}

/** A tunnel's `remote`: a multiaddr ("/ip4/…/p2p/<id>") or a bare peer id. */
export function meshTarget(remote: string): PeerId | Multiaddr {
  return remote.startsWith('/') ? multiaddr(remote) : peerIdFromString(remote);
}

interface IdentityDocShape extends MeshIdentityDoc { devices?: Record<string, DeviceRecord> }

/**
 * A backup node lists itself in the vault's devices (signed by the Ghost ID like every device), so the owner can
 * see it and revoke it from any other device. A node that finds itself revoked says so and stays out of the mesh.
 */
export async function registerNodeDevice(docs: DocStore, node: { libp2p: Libp2p; identity: Identity }, name = `Node on ${hostname()}`): Promise<void> {
  const peerId = node.libp2p.peerId.toString();
  const deviceId = `node-${peerId.slice(-12).toLowerCase()}`;
  const doc = await docs.get<IdentityDocShape>('identity:v1');
  if (REVOKED.get(doc, deviceId)) throw new MeshError('this node was revoked from the vault’s devices; it takes no part in the mesh');
  const have = DEVICES.get(doc, deviceId) as DeviceRecord | undefined;
  if (have && have.peerId === peerId && have.name === name) return;
  const rec = await signDeviceRecord(node.identity, { deviceId, name, peerId, added: have?.added ?? Date.now() });
  await docs.change<IdentityDocShape>('identity:v1', (d) => { DEVICES.put(d, deviceId, rec); });
}

/**
 * Registers the node now and again whenever the identity document changes without it: a node that registered before
 * its first sync made its own `devices` map, and merging it with the vault's document keeps only one of the two maps,
 * so its record can vanish. Registering is idempotent, so this never loops.
 */
export function keepNodeDevice(
  docs: DocStore, node: { libp2p: Libp2p; identity: Identity }, register: typeof registerNodeDevice, log: (line: string) => void,
): () => void {
  let busy = false;
  let refused = false;
  const run = (): void => {
    if (busy || refused) return;
    busy = true;
    void register(docs, node).catch((err: unknown) => {
      if (err instanceof MeshError) refused = true; // revoked: say it once, stop trying
      log(`mesh: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { busy = false; });
  };
  run();
  return docs.onChange((id) => { if (id === 'identity:v1') run(); });
}
