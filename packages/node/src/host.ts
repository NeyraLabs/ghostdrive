/**
 * GhostNode: a libp2p host + local block store + block exchange + encrypted drive, in one object.
 */

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLibp2p } from 'libp2p';
import type { Libp2p } from '@libp2p/interface';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { NODE_RELAY_RESERVATIONS, PUBLIC_RELAY_MAX_CONNECTIONS, PUBLIC_RELAY_RESERVATIONS, releaseOnDisconnect } from './relayReservations.js';
import { dcutr } from '@libp2p/dcutr';
import { gossipsub } from '@libp2p/gossipsub';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { kadDHT, passthroughMapper } from '@libp2p/kad-dht';
import { mdns } from '@libp2p/mdns';
import { bootstrap } from '@libp2p/bootstrap';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { multiaddr } from '@multiformats/multiaddr';

import { Drive, ErasureBlockstore, FILES_DOC, ReplicaBlockstore, KeyRing, VaultIndex, VerifyingBlockstore, signIdentityRecord, upsertFileRecord, type Blockstore, type DocStore, type Envelope, type FilesDoc, type Identity, type IdentityRecord, type Mailbox, type MeshIdentityDoc, type VaultEntry } from '@ghostdrive/protocol';
import { FsBlockstore } from './fsBlockstore.js';
import { BlockExchange, InboundRateLimiter, Messenger, NODE_CONNECTION_LIMITS, NetworkBlockstore, SubnetLimiter, combineGaters, keepAlive, redialBootstrap } from '@ghostdrive/swarm';
import { RendezvousServer } from './rendezvous.js';
import { CloudflaredIncomingMessage } from './clientIp.js';
import type { NodeMemory } from './memory.js';
import type { Mesh } from './mesh.js';
import { hostOptionsFor, hostStartsRegistered, type DaemonStop } from './extensions.js';
import { Inbox, Outbox, type InboxLimits } from './mailbox.js';
import { FsVaultKV, type Repo } from './repo.js';

export const DHT_PROTOCOL = '/ghostdrive/kad/1.0.0';

/** Loopback, private, link-local, CGNAT/tailnet and unspecified IPv4 ranges, by first two octets. */
function ip4Private(a: number, b: number): boolean {
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** The eight groups of an IPv6 address in any spelling (compressed, expanded, dotted tail), or null when malformed. */
function expandIp6(addr: string): number[] | null {
  let a = addr.toLowerCase();
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (dotted) {
    const o = dotted.slice(2).map(Number);
    if (o.some((x) => x > 255)) return null;
    a = `${dotted[1]}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const parts = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (!parts.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return parts.map((g) => parseInt(g, 16));
}

/** IPv4/IPv6 addresses that mean nothing (or too much) to a stranger: loopback, private, link-local, CGNAT/tailnet. */
export function isPrivateAddress(ma: string): boolean {
  const v4 = /^\/ip4\/(\d+)\.(\d+)\.\d+\.\d+/.exec(ma);
  if (v4) return ip4Private(Number(v4[1]), Number(v4[2]));
  const v6 = /^\/ip6\/([^/]+)/.exec(ma);
  if (v6) {
    const g = expandIp6(v6[1] ?? '');
    if (!g) return false;
    if (g.every((x) => x === 0)) return true; // unspecified, any spelling of ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // loopback, any spelling of ::1
    if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80) return true; // unique-local / link-local
    // an IPv4-mapped address (::ffff:127.0.0.1, ::ffff:7f00:1) is its IPv4 address
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return ip4Private(g[6]! >> 8, g[6]! & 0xff);
  }
  return false;
}

/** Keeps only addresses a stranger can use (DNS names, public IPs, relay circuits). */
export function publicOnly<T extends { toString(): string }>(addrs: T[]): T[] {
  return addrs.filter((a) => !isPrivateAddress(a.toString()));
}

/** Per relayed connection on a public relay: enough for a large file, short enough that one stream cannot hog it. */
/** Connections from one IPv4 /24 or IPv6 /48 on a public relay (a carrier NAT puts many people behind one range). */
export const PUBLIC_RELAY_MAX_PER_SUBNET = 32;

export const PUBLIC_RELAY_LIMITS = Object.freeze({ defaultDataLimit: 1n << 30n, defaultDurationLimit: 30 * 60_000 });

/** Product slots on the node; empty here, filled by `declare module './host.js'` in the product files that own each type. */
export interface NodeSlots {}

export interface GhostNodeOptions {
  readonly listen: readonly string[];
  readonly bootstrap?: readonly string[];
  /** Public addresses to announce in addition to the detected ones (repo.ts `announce`). */
  readonly announce?: readonly string[];
  readonly mdns?: boolean;
  readonly identitySeed: Uint8Array;
  readonly vaultRoot: Uint8Array;
  /** Block store for this node's own blocks (FsBlockstore on disk, MemoryBlockstore in tests). */
  readonly blocks: Blockstore;
  readonly indexDir?: string;
  readonly provide?: boolean;
  /** Most connections accepted from one IPv4 /24 or IPv6 /48 (private and loopback ranges exempt). Default 8, 32 on a public relay. */
  readonly maxPerSubnet?: number;
  /**
   * A relay behind a local cloudflared: take a WebSocket client's address from CF-Connecting-IP when the TCP peer is
   * loopback (clientIp.ts), so the per-IP rate and the subnet cap count real clients instead of exempting them all.
   */
  readonly behindCloudflared?: boolean;
  /** How long a swarm fetch waits for a block before giving up (then erasure repair is tried). Default 20 s. */
  readonly fetchTimeoutMs?: number;
  /** Where the inbox and outbox live (<repo>/mail); in memory tests pass a temp dir. */
  readonly mailDir?: string;
  /** Inbox limits (whole inbox, per sender, bytes); defaults in mailbox.ts. */
  readonly inboxLimits?: InboxLimits;
  /** The owner's alias claim, put in the identity record this node answers with. */
  readonly alias?: string;
  /**
   * Behind NAT: also listen through a relay (a reservation on a bootstrap relay), so the owner's other devices can
   * reach this node; DCUtR then upgrades such a relayed connection to a direct one when the NATs allow it.
   */
  readonly relayListen?: boolean;
  /** Run gossipsub (libp2p's `pubsub` service) so a start hook (extensions.ts `registerHostStart`) can carry topics; off unless asked. */
  readonly pubsub?: boolean;
  /** Tests only: relay reservation table size, TTL and the grace before a gone peer's reservation is released. */
  readonly relayReservations?: { readonly maxReservations?: number; readonly reservationTtl?: number; readonly releaseGraceMs?: number };
}

export class GhostNode {
  private reprovideTimer: NodeJS.Timeout | undefined;
  /** Stops releasing relay reservations of peers that left (relayReservations.ts). */
  private stopReservationRelease: (() => void) | undefined;
  private stopRedial: (() => void) | undefined;
  /** Presence table for the devices connected here (set right after construction). */
  rendezvous: RendezvousServer | null = null;
  /** Called for every envelope that arrives for this Ghost ID, next to the inbox (a product built on the node sets it). */
  onEnvelope: ((env: Envelope, fromPeer: string) => Promise<void>) | null = null;
  /** The vault's memory index, when this node is a backup device with memory on (memory.ts). */
  memory: NodeMemory | null = null;
  /** What product code attached to this node (declared by the product); empty in the core. */
  readonly slots: NodeSlots = {};
  /** What host start hooks asked to stop with the node (extensions.ts). */
  private readonly hostStops: DaemonStop[] = [];
  /** The private network of the owner's devices and its tunnels (mesh.ts). */
  mesh: Mesh | null = null;
  /**
   * The vault's documents, when this node is a backup device (backup.ts): a file added here (CLI, API, MCP) also goes
   * into the vault's file list, so the person's other devices see it and every backup keeps its blocks.
   */
  vaultDocs: DocStore | null = null;
  /** Reads the vault's identity document for the mesh (epoch, revoked devices), when this node holds the vault's documents. */
  meshIdentity: (() => Promise<Partial<MeshIdentityDoc> | null>) | null = null;

  private constructor(
    readonly libp2p: Libp2p,
    readonly local: Blockstore,
    readonly exchange: BlockExchange,
    readonly network: NetworkBlockstore,
    /**
     * Reads: the swarm, and when a block is gone everywhere, rebuilt from the other shards of its erasure stripe.
     * Layouts of the files this node keeps under deals are added by the keeper (owner.json).
     */
    readonly reader: ErasureBlockstore,
    readonly keys: KeyRing,
    readonly drive: Drive,
    readonly index: VaultIndex | undefined,
    /** The owner's Ghost ID key: this node receives and sends for it. */
    readonly identity: Identity,
    readonly mailbox: Mailbox,
    readonly messenger: Messenger,
    readonly inbox: Inbox,
    readonly outbox: Outbox,
    private alias: string | undefined,
    /** Deals' whitened copies of the shards this node keeps (protocol replicas.ts), read under `reader`. */
    readonly replicas: ReplicaBlockstore,
  ) {}

  /** The record other peers get when they ask who this node receives for. */
  identityRecord(): Promise<IdentityRecord> {
    return signIdentityRecord(this.identity, this.mailbox, { ...(this.alias ? { alias: this.alias } : {}), reach: this.addresses.filter((a) => !a.includes('/127.0.0.1/')) });
  }

  setAlias(alias: string | undefined): void { this.alias = alias; }

  static async create(opts: GhostNodeOptions): Promise<GhostNode> {
    const privateKey = await generateKeyPairFromSeed('Ed25519', opts.identitySeed);
    const peerDiscovery = [];
    if (opts.mdns ?? false) peerDiscovery.push(mdns({ serviceTag: 'ghostdrive' }));
    if (opts.bootstrap && opts.bootstrap.length > 0) peerDiscovery.push(bootstrap({ list: [...opts.bootstrap] }));

    const isPublic = !!opts.announce && opts.announce.length > 0;
    // A public relay serves whole carrier NATs from one /24 once it sees real client addresses (behindCloudflared).
    const subnets = new SubnetLimiter({ maxPerSubnet: opts.maxPerSubnet ?? (isPublic ? PUBLIC_RELAY_MAX_PER_SUBNET : undefined) });
    // Per IP for direct connections, per remote peer for relayed circuits (libp2p's own per-host limit counted every
    // circuit through one relay as that relay, so a NAT'd node reached by many peers at once refused them).
    const inbound = new InboundRateLimiter();
    const { releaseGraceMs, ...reservationOverrides } = opts.relayReservations ?? {};
    const reservations = { ...(isPublic ? PUBLIC_RELAY_RESERVATIONS : NODE_RELAY_RESERVATIONS), ...reservationOverrides };
    const libp2p = await createLibp2p({
      privateKey,
      addresses: {
        listen: [...opts.listen, ...(opts.relayListen ? ['/p2p-circuit'] : [])],
        // A public node (relay) names its public addresses; its loopback and private ones (the tunnel's local hop,
        // LAN, tailnet) are then never advertised to strangers. It still listens on them.
        ...(opts.announce && opts.announce.length > 0 ? { appendAnnounce: [...opts.announce], announceFilter: publicOnly } : {}),
      },
      connectionManager: { ...NODE_CONNECTION_LIMITS, ...(isPublic ? { maxConnections: PUBLIC_RELAY_MAX_CONNECTIONS } : {}) },
      connectionGater: combineGaters(subnets.gater(), inbound.gater()),
      // The relay transport dials devices that are only reachable through a relay (both behind NAT).
      transports: [tcp(), webSockets(opts.behindCloudflared ? { http: { IncomingMessage: CloudflaredIncomingMessage } } : {}), circuitRelayTransport()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      peerDiscovery,
      services: {
        identify: identify(),
        ping: ping(),
        // Lets browsers behind NAT reserve a slot here and signal WebRTC to each other through this node.
        // A public relay (a node that announces public addresses) carries real transfers:
        // libp2p's default cap cuts a relayed connection after 128 KiB or 2 minutes, which stalled any block fetch
        // from a node behind NAT. Measured: 0.06 MB arrived of 16 MB with the default, all 16 MB in 1.8 s with these.
        // Ordinary nodes keep the strict default so a home node is never a free relay for strangers.
        // Reservations: more slots and a 30-minute TTL on a public relay, and a peer that leaves gives its slot back
        // (relayReservations.ts); libp2p's own limits alone held every slot for 2 hours, so short-lived peers filled the table.
        relay: circuitRelayServer({ reservations: { ...reservations, ...(isPublic ? PUBLIC_RELAY_LIMITS : {}) } }),
        // Hole punching: a relayed connection between two NATed nodes is upgraded to a direct one when possible.
        dcutr: dcutr(),
        dht: kadDHT({ protocol: DHT_PROTOCOL, clientMode: false, peerInfoMapper: passthroughMapper }),
        // topics a start hook carries, off unless asked. gossipsub's default score punishes more than 10 peers on one IP;
        // a relay behind cloudflared sees every client as 127.0.0.1, so past ten browsers it would graylist them all.
        // Abuse is held by the hook's topic validator and the inbound limits instead.
        ...(opts.pubsub ? { pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, scoreParams: { IPColocationFactorWeight: 0 } }) } : {}),
        // where this node listens, even the addresses it does not announce (for the CLI, the API and local tools)
        listening: (components: { transportManager: { getAddrs(): { toString(): string }[] } }) => ({
          addrs: (): string[] => components.transportManager.getAddrs().map((a) => a.toString()),
        }),
      },
    });

    subnets.attach(libp2p);
    // Bootstrap peers stay connected under connection pressure, so a flood of attacker peers cannot eclipse us.
    if (opts.bootstrap && opts.bootstrap.length > 0) await keepAlive(libp2p, opts.bootstrap);
    // and if libp2p's own redials run out (the relay was down for a while), dial them again every minute
    const stopRedial = opts.bootstrap && opts.bootstrap.length > 0 ? redialBootstrap(libp2p, opts.bootstrap) : undefined;
    const local = new VerifyingBlockstore(opts.blocks);
    const exchange = new BlockExchange(libp2p, local);
    await exchange.start();
    // Presence for the devices that connect here: opaque keys, sealed blobs, minutes of memory (swarm rendezvous.ts).
    const rendezvous = new RendezvousServer(libp2p);
    await rendezvous.start();
    const network = new NetworkBlockstore(libp2p, local, exchange, {
      provide: opts.provide ?? true, ...(opts.fetchTimeoutMs !== undefined ? { timeoutMs: opts.fetchTimeoutMs } : {}),
    });
    const replicas = new ReplicaBlockstore(network);
    const reader = new ErasureBlockstore(replicas);
    const keys = await KeyRing.fromRootMaterial(opts.vaultRoot);
    const drive = new Drive(reader, keys);
    const index = opts.indexDir ? new VaultIndex(new FsVaultKV(opts.indexDir), keys) : undefined;
    const identity = await keys.identity();
    const mailbox = await keys.mailbox();
    const mailDir = opts.mailDir ?? (opts.indexDir ? join(opts.indexDir, '..', 'mail') : join(tmpdir(), `ghostdrive-mail-${libp2p.peerId.toString().slice(-8)}`));
    const inbox = new Inbox(join(mailDir, 'inbox'), opts.inboxLimits ?? {});
    let node: GhostNode | undefined;
    const messenger = new Messenger(libp2p, {
      ghostId: identity.ghostId,
      sign: (m) => identity.sign(m),
      identityRecord: () => node!.identityRecord(),
      // a hook sees each envelope too; the inbox keeps it for the person's app either way
      onMessage: (env, from) => { void node?.onEnvelope?.(env, from.toString()); return inbox.put(env, from.toString()); },
    });
    const outbox = new Outbox(join(mailDir, 'outbox'), messenger);
    node = new GhostNode(libp2p, local, exchange, network, reader, keys, drive, index, identity, mailbox, messenger, inbox, outbox, opts.alias, replicas);
    node.rendezvous = rendezvous;
    for (const h of hostStartsRegistered()) {
      const stop = await h.run({ node, options: opts });
      if (stop) node.hostStops.push(stop);
    }
    node.stopReservationRelease = releaseOnDisconnect(libp2p, releaseGraceMs);
    node.stopRedial = stopRedial;
    await messenger.start();
    outbox.start();
    return node;
  }

  static async fromRepo(repo: Repo, overrides: { listen?: readonly string[] } = {}): Promise<GhostNode> {
    return GhostNode.create({
      listen: overrides.listen ?? repo.config.listen,
      bootstrap: repo.config.bootstrap,
      announce: repo.config.announce,
      mdns: repo.config.mdns,
      identitySeed: repo.identitySeed,
      vaultRoot: repo.vaultRoot,
      blocks: new FsBlockstore(join(repo.path, 'blocks')),
      indexDir: join(repo.path, 'index'),
      mailDir: join(repo.path, 'mail'),
      ...(repo.config.alias ? { alias: repo.config.alias } : {}),
      ...(repo.config.behindCloudflared ? { behindCloudflared: true } : {}),
      // a node with public addresses is reachable as is; one behind NAT listens through its bootstrap relays
      relayListen: repo.config.announce.length === 0 && repo.config.bootstrap.length > 0,
      ...hostOptionsFor(repo),
    });
  }

  get peerId(): string { return this.libp2p.peerId.toString(); }
  /** Every address this node is reachable at, announced or not (each with its peer id). */
  get addresses(): string[] {
    const announced = this.libp2p.getMultiaddrs().map((m) => m.toString());
    const id = this.libp2p.peerId.toString();
    const svc = (this.libp2p.services as { listening?: { addrs(): string[] } }).listening;
    const listening = (svc?.addrs() ?? []).filter((a) => !a.endsWith('/p2p-circuit')).map((a) => (a.includes('/p2p/') ? a : `${a}/p2p/${id}`));
    return [...new Set([...listening, ...announced])];
  }

  /** What strangers learn from this node: its announced addresses only. */
  get announcedAddresses(): string[] { return this.libp2p.getMultiaddrs().map((m) => m.toString()); }

  /** Lists a stored file on this node and, when this node holds the vault's documents, in the vault's file list. */
  async addFile(entry: VaultEntry): Promise<{ inVault: boolean }> {
    await this.index?.add(entry);
    if (!this.vaultDocs) return { inVault: false };
    await this.vaultDocs.change<FilesDoc>(FILES_DOC, (d) => upsertFileRecord(d, entry));
    return { inVault: true };
  }

  async dial(addr: string): Promise<void> {
    await this.libp2p.dial(multiaddr(addr), { signal: AbortSignal.timeout(15_000) });
  }

  /** Start periodic reprovide (records in the DHT expire; the swarm must keep hearing from us). */
  startReprovide(intervalMs = 12 * 60 * 60 * 1000): void {
    void this.network.reprovideAll();
    this.reprovideTimer = setInterval(() => { void this.network.reprovideAll(); }, intervalMs);
    this.reprovideTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.reprovideTimer) clearInterval(this.reprovideTimer);
    this.stopReservationRelease?.();
    this.stopRedial?.();
    this.outbox.stop();
    await this.messenger.stop().catch(() => undefined);
    await this.rendezvous?.stop().catch(() => undefined);
    for (const stop of this.hostStops) await (async () => stop())().catch(() => undefined);
    await this.exchange.stop().catch(() => undefined);
    await this.libp2p.stop();
  }
}
