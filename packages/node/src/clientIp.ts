/**
 * The real client address of a WebSocket connection that reaches a relay through cloudflared.
 *
 * A public relay can sit behind a Cloudflare tunnel: cloudflared next to the relay opens every client's WebSocket to
 * 127.0.0.1, so libp2p saw each connection as coming from loopback, and the per-IP rate limit and the subnet cap
 * (swarm hardening.ts) exempted all of them. Cloudflare names the client in the `CF-Connecting-IP` header of the
 * upgrade request. @libp2p/websockets builds a connection's remote address from `req.socket.remoteAddress` of that
 * request and accepts Node's `http.ServerOptions`, so an IncomingMessage class (the documented `IncomingMessage`
 * server option) can set the socket's address from the header before libp2p reads it.
 *
 * The header is trusted only when this is switched on (`ghostdrive behind-cloudflared on`, config
 * `behindCloudflared`) AND the TCP peer is loopback, i.e. the request came through the local cloudflared: a client
 * that dials the WebSocket port directly keeps its own address however it fills the header. A request without the
 * header, or with two of them, or with a value that is not an IP, keeps the loopback address.
 */
import { IncomingMessage } from 'node:http';
import { isIP, Socket } from 'node:net';
import { hostKeyOf } from '@ghostdrive/swarm';

const HEADER = 'cf-connecting-ip';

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

/** The IPv4 address an IPv4-mapped IPv6 address names (::ffff:a.b.c.d, either spelling, any case), or null. */
function mappedIp4(ip: string): string | null {
  if (isIP(ip) !== 6) return null;
  const g = expandIp6(ip);
  if (!g || !g.slice(0, 5).every((x) => x === 0) || g[5] !== 0xffff) return null;
  return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.');
}

/** net.Socket's own remoteAddress getter, to read the TCP peer even after an earlier request set the property. */
const socketRemoteAddress = Object.getOwnPropertyDescriptor(Socket.prototype, 'remoteAddress')?.get;

/** 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  const v4 = mappedIp4(ip) ?? ip;
  if (isIP(v4) === 4) return v4.startsWith('127.');
  if (isIP(ip) !== 6) return false;
  const g = expandIp6(ip);
  return g !== null && g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
}

/** The client IP from raw header lines (name, value, name, value, ...): exactly one CF-Connecting-IP holding an IP. */
export function cloudflaredClientIp(rawHeaders: readonly string[]): string | null {
  let found: string | null = null;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() !== HEADER) continue;
    if (found !== null) return null;
    found = rawHeaders[i + 1]!.trim();
  }
  if (!found) return null;
  const ip = mappedIp4(found) ?? found;
  return isIP(ip) ? ip.toLowerCase() : null;
}

/** The address libp2p will see for a request on `socket` with these headers. */
export function clientAddressFor(socket: Socket, rawHeaders: readonly string[]): string | undefined {
  const peer = socketRemoteAddress ? (socketRemoteAddress.call(socket) as string | undefined) : socket.remoteAddress;
  if (!isLoopbackIp(peer)) return peer;
  return cloudflaredClientIp(rawHeaders) ?? peer;
}

const NETWORK_KEY = /^(4:\d{1,3}(\.\d{1,3}){3}|6:[0-9a-f:]+::\/64)$/;

/**
 * The network one client counts as for a budget: an IPv4 address, or an IPv6 address's /64 (one home or one server is
 * given a whole /64, so each of its addresses must not get a budget of its own). Already a network
 * key: returned as it is.
 */
export function networkOf(address: string): string {
  if (NETWORK_KEY.test(address)) return address;
  const ip = mappedIp4(address) ?? address;
  const v = isIP(ip);
  return v ? hostKeyOf(v === 6 ? `/ip6/${ip}` : `/ip4/${ip}`) : ip || '?';
}

/**
 * The client of an HTTP request to a relay service: CF-Connecting-IP when the TCP peer is the local cloudflared
 * (loopback), else the peer itself, so a client that reaches the port another way cannot name itself. Budgets key it
 * by `networkOf`; Turnstile is told the address itself.
 */
export function requestIp(req: { readonly rawHeaders: readonly string[]; readonly socket: { readonly remoteAddress?: string | undefined } }, trusted: readonly string[] = []): string {
  const peer = req.socket.remoteAddress ?? '';
  const bare = (mappedIp4(peer) ?? peer).toLowerCase();
  const isTrusted = trusted.some((t) => (mappedIp4(t) ?? t).toLowerCase() === bare);
  return (isLoopbackIp(peer) || isTrusted ? cloudflaredClientIp(req.rawHeaders) : null) ?? (peer || '?');
}

/**
 * `requestIp` as the network it counts against. `trusted`: tunnel hosts besides loopback whose CF-Connecting-IP
 * counts (a gateway behind a reverse proxy on another host).
 */
export function requestNetwork(req: Parameters<typeof requestIp>[0], trusted: readonly string[] = []): string { return networkOf(requestIp(req, trusted)); }

const sockets = new WeakMap<IncomingMessage, Socket>();
const settled = new WeakSet<IncomingMessage>();

/**
 * An IncomingMessage whose socket reports the cloudflared client's address once the request's headers are in. Each
 * request sets it again (and clears it when it carries no header), so a kept-alive tunnel connection reused for
 * another client never keeps the previous client's address.
 */
export class CloudflaredIncomingMessage extends IncomingMessage {}

// Node assigns `this.socket` in the IncomingMessage constructor; an accessor on the subclass keeps that socket and
// stamps it on the first read after the headers are parsed (ws hands libp2p `req` right after the upgrade).
Object.defineProperty(CloudflaredIncomingMessage.prototype, 'socket', {
  configurable: true,
  enumerable: true,
  get(this: IncomingMessage): Socket | undefined {
    const socket = sockets.get(this);
    if (socket && !settled.has(this) && this.rawHeaders && this.rawHeaders.length > 0) {
      settled.add(this);
      const addr = clientAddressFor(socket, this.rawHeaders);
      const peer = socketRemoteAddress ? (socketRemoteAddress.call(socket) as string | undefined) : undefined;
      if (addr && addr !== peer) Object.defineProperty(socket, 'remoteAddress', { configurable: true, enumerable: true, value: addr });
      else delete (socket as unknown as Record<string, unknown>).remoteAddress;
    }
    return socket;
  },
  set(this: IncomingMessage, socket: Socket) { sockets.set(this, socket); },
});
