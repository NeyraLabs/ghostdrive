/**
 * Network hardening for Ghostdrive peers against eclipse/Sybil attacks and denial of service.
 *
 *   subnet cap      at most `maxPerSubnet` connections from one IPv4 /24 or IPv6 /48. Renting many addresses in one
 *                   range is cheap; spreading over many ranges is not, so one operator cannot fill a node's peer
 *                   table (the first step of an eclipse attack). Loopback and private ranges are exempt by default:
 *                   they are the user's own machines (a local node, a LAN).
 *   limits          total connections, pending inbound handshakes and per-host inbound rate (libp2p's own knobs).
 *   keep-alive      bootstrap peers are tagged keep-alive, so the connection manager never prunes them when an
 *                   attacker floods the node with connections: the node always keeps honest neighbours to look up from.
 *
 * Residual risk, stated plainly: js kad-dht has no disjoint-path lookups (S/Kademlia), so a well-funded attacker
 * spread over many subnets can still bias lookups. Every block is verified by CID, so that costs availability, never
 * integrity.
 */

import type { ConnectionGater, Libp2p, MultiaddrConnection, PeerId } from '@libp2p/interface';
import { KEEP_ALIVE } from '@libp2p/interface';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';

/** Connection limits for an always-on node (servers, desktop nodes). */
export const NODE_CONNECTION_LIMITS = Object.freeze({
  maxConnections: 300,
  /** Inbound connections still in the handshake; a SYN-style flood stops here. */
  maxIncomingPendingConnections: 32,
  /**
   * libp2p's own per-host inbound rate. Set high on purpose: libp2p keys it by the first address component, so every
   * circuit through one relay counted as one host and a NAT'd node reached by several peers at once refused them.
   * The real per-host limit is InboundRateLimiter (in the gater): per IP for direct connections, per remote peer for
   * relayed ones.
   */
  inboundConnectionThreshold: 1000,
  maxParallelDials: 50,
  /**
   * Redials of a keep-alive (bootstrap) peer after it drops: from 2 s, doubling, ten times (about half an hour). The
   * default (five from 1 s, about 30 s) ran out while a relay restarted behind a tunnel, and the node
   * stayed off the relay until it was restarted itself; redialBootstrap is the backstop after that.
   */
  reconnectRetries: 10,
  reconnectRetryInterval: 2_000,
});

/**
 * Dials each bootstrap address again every `everyMs` while this node has no connection to that peer. libp2p's own
 * keep-alive reconnects give up after a few tries; a relay that is down for longer than that would otherwise lose
 * the node until a restart. Returns a stop function.
 */
export function redialBootstrap(
  node: { getConnections(peer?: PeerId): unknown[]; dial(addr: Multiaddr): Promise<unknown> },
  addrs: readonly string[], everyMs = 60_000,
): () => void {
  const targets = addrs.flatMap((a) => {
    try {
      const ma = multiaddr(a);
      const id = [...ma.getComponents()].reverse().find((c) => c.name === 'p2p')?.value;
      return id ? [{ ma, peer: peerIdFromString(id) }] : [];
    } catch { return []; }
  });
  if (targets.length === 0) return () => undefined;
  const timer = setInterval(() => {
    for (const t of targets) if (node.getConnections(t.peer).length === 0) void node.dial(t.ma).catch(() => undefined);
  }, everyMs);
  (timer as { unref?: () => void }).unref?.(); // Node: do not keep the process alive for this
  return () => clearInterval(timer);
}

export const DEFAULT_MAX_PER_SUBNET = 8;

/** Inbound connection attempts per second allowed from one host (direct) or one remote peer (relayed). */
export const INBOUND_PER_SECOND = 5;

const IP4 = /^\/ip4\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/|$)/;
const IP6 = /^\/ip6\/([0-9a-f:.]+)(?:\/|$)/i;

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
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** The IPv4 octets of an IPv4-mapped IPv6 address (::ffff:a.b.c.d, either spelling), or null. */
function mappedIp4(g: number[]): number[] | null {
  return g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff
    ? [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff]
    : null;
}

/** Loopback, private (RFC 1918), link-local and CGNAT IPv4 ranges, by first two octets. */
function ip4Private(a: number, b: number): boolean {
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * The subnet an address belongs to for rate limiting: "4:a.b.c" (/24) or "6:g0:g1:g2" (/48).
 * Null for addresses without a direct IP (relayed circuits, WebRTC via relay, DNS names).
 */
export function subnetOf(addr: Multiaddr | string): string | null {
  const s = addr.toString();
  if (s.includes('/p2p-circuit')) return null;
  const m4 = IP4.exec(s);
  if (m4) return `4:${m4[1]}.${m4[2]}.${m4[3]}`;
  const m6 = IP6.exec(s);
  if (m6) {
    const g = expandIp6(m6[1]!);
    if (!g) return null;
    const mapped = mappedIp4(g);
    return mapped ? `4:${mapped[0]}.${mapped[1]}.${mapped[2]}` : `6:${g[0]!.toString(16)}:${g[1]!.toString(16)}:${g[2]!.toString(16)}`;
  }
  return null;
}

/**
 * The bucket one host is counted in for the per-IP rate: the IPv4 address itself, or the IPv6 /64 (one customer's
 * line usually gets a whole /64, so per-address counting let one host rotate through 2^64 addresses).
 */
export function hostKeyOf(addr: Multiaddr | string): string {
  const s = addr.toString();
  const m4 = IP4.exec(s);
  if (m4) return `4:${m4.slice(1, 5).join('.')}`;
  const m6 = IP6.exec(s);
  if (m6) {
    const g = expandIp6(m6[1]!);
    if (g) {
      const mapped = mappedIp4(g);
      return mapped ? `4:${mapped.join('.')}` : `6:${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
    }
  }
  return s;
}

/** Loopback, private (RFC 1918 / ULA), link-local and CGNAT addresses: the user's own machines and LANs. */
export function isPrivateAddress(addr: Multiaddr | string): boolean {
  const s = addr.toString();
  const m4 = IP4.exec(s);
  if (m4) {
    return ip4Private(Number(m4[1]), Number(m4[2]));
  }
  const m6 = IP6.exec(s);
  if (m6) {
    const g = expandIp6(m6[1]!);
    if (!g) return false;
    const mapped = mappedIp4(g);
    if (mapped) return ip4Private(mapped[0]!, mapped[1]!);
    const loopback = g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
    return loopback || (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80;
  }
  return false;
}

export interface SubnetLimiterOptions {
  readonly maxPerSubnet?: number;
  /** Apply the cap to private and loopback addresses too (default false). */
  readonly limitPrivate?: boolean;
}

/**
 * Refuses inbound connections from a subnet that already holds `maxPerSubnet` connections. Create it before the
 * node (its gater goes into createLibp2p), then `attach` the node so it can count live connections.
 */
export class SubnetLimiter {
  private node: Pick<Libp2p, 'getConnections'> | null = null;
  readonly maxPerSubnet: number;
  private readonly limitPrivate: boolean;
  refused = 0;

  constructor(opts: SubnetLimiterOptions = {}) {
    this.maxPerSubnet = opts.maxPerSubnet ?? DEFAULT_MAX_PER_SUBNET;
    this.limitPrivate = opts.limitPrivate ?? false;
  }

  attach(node: Pick<Libp2p, 'getConnections'>): void { this.node = node; }

  /** True when a new connection from `remote` must be refused. */
  deny(remote: Multiaddr | string): boolean {
    if (!this.node) return false;
    if (!this.limitPrivate && isPrivateAddress(remote)) return false;
    const subnet = subnetOf(remote);
    if (!subnet) return false;
    let open = 0;
    for (const c of this.node.getConnections()) if (subnetOf(c.remoteAddr) === subnet) open += 1;
    if (open < this.maxPerSubnet) return false;
    this.refused += 1;
    return true;
  }

  gater(): Partial<ConnectionGater> {
    return { denyInboundConnection: (maConn: MultiaddrConnection) => this.deny(maConn.remoteAddr) };
  }
}

/**
 * Per-source inbound rate limit. A direct connection is counted against its remote IP (public addresses only, an
 * IPv6 address by its /64, see hostKeyOf; a relay behind cloudflared sees the real client IP, node clientIp.ts); a
 * relayed circuit is counted against the peer at the other end of the circuit, not the relay, so one busy relay does
 * not lock everyone out of a node behind NAT while one peer still cannot flood it. The global caps (maxConnections, pending handshakes) and the
 * subnet cap still apply to everything.
 */
export class InboundRateLimiter {
  private readonly hits = new Map<string, number[]>();
  refused = 0;

  constructor(readonly perSecond = INBOUND_PER_SECOND, private readonly now: () => number = Date.now) {}

  /** Records one attempt from `key`; true when it must be refused. */
  hit(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < 1000);
    if (recent.length >= this.perSecond) { this.hits.set(key, recent); this.refused += 1; return true; }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 4096) for (const [k, v] of this.hits) if (v.every((x) => t - x >= 1000)) this.hits.delete(k);
    return false;
  }

  gater(): Partial<ConnectionGater> {
    return {
      denyInboundConnection: (maConn: MultiaddrConnection) => {
        const remote = maConn.remoteAddr.toString();
        if (remote.includes('/p2p-circuit')) return false; // counted per remote peer below
        // Loopback and private addresses are exempt, as for the subnet cap: the user's own machines and LAN, and the
        // local hop of a tunnel. a public relay behind a tunnel receives every client through cloudflared on 127.0.0.1, so a
        // per-IP limit there was a limit of five new connections per second for the whole network.
        if (isPrivateAddress(remote)) return false;
        return this.hit(`ip:${hostKeyOf(remote)}`);
      },
      denyInboundRelayedConnection: (_relay, remotePeer) => this.hit(`peer:${remotePeer.toString()}`),
    };
  }
}

/** One gater from several: a connection is denied when any of them denies it. */
export function combineGaters(...gaters: Partial<ConnectionGater>[]): Partial<ConnectionGater> {
  const out: Partial<ConnectionGater> = {};
  const names = new Set(gaters.flatMap((g) => Object.keys(g))) as Set<keyof ConnectionGater>;
  for (const name of names) {
    const fns = gaters.map((g) => g[name]).filter((f): f is NonNullable<typeof f> => typeof f === 'function');
    (out as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      for (const f of fns) if (await (f as (...a: unknown[]) => boolean | Promise<boolean>)(...args)) return true;
      return false;
    };
  }
  return out;
}

/**
 * Tags the peers of `addrs` (multiaddrs ending in /p2p/<id>) keep-alive, so the connection manager reconnects them
 * and never prunes them under connection pressure. Addresses without a peer id are skipped.
 */
export async function keepAlive(node: Pick<Libp2p, 'peerStore'>, addrs: readonly string[]): Promise<number> {
  let tagged = 0;
  for (const a of addrs) {
    const id = [...multiaddr(a).getComponents()].reverse().find((c) => c.name === 'p2p')?.value;
    if (!id) continue;
    await node.peerStore.merge(peerIdFromString(id), {
      multiaddrs: [multiaddr(a)],
      tags: { [KEEP_ALIVE]: { value: 1 } },
    });
    tagged += 1;
  }
  return tagged;
}
