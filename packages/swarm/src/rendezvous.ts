/**
 * Presence through a node: /ghostdrive/rendezvous/1.0.0
 *
 * Devices of one user find each other through the DHT (a secret daily key), which takes a lookup and is polled every
 * minute. With one relay in the picture there is a shorter path: every device tells the node it is connected to
 * "I am under key K, here is my sealed announcement and my addresses", and asks who else is under K. The node keeps
 * the entries in memory for a few minutes and hands them back; the key is an opaque digest and the announcement is
 * ciphertext, so the node learns that two peers share a key and nothing else. Devices poll every few seconds, so a
 * second device is found in seconds and a change announced through the same entry reaches it on the next poll.
 *
 *   → frame: JSON { v: 1, key, register?: { blob (base64url), addrs }, want: true }
 *   ← frame: JSON { v: 1, peers: [{ id, addrs, blob }] }        the others under `key`, never the requester
 */
import type { Libp2p, PeerId, Stream } from '@libp2p/interface';
import { lpStream } from '@libp2p/utils';
import { openStream } from './streams.js';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { base64urlDecode, base64urlEncode } from '@ghostdrive/protocol';

export const RENDEZVOUS_PROTOCOL = '/ghostdrive/rendezvous/1.0.0';
export const MAX_RENDEZVOUS_FRAME = 64 * 1024;
/** Entries older than this are dropped by the node; clients re-register well within it. */
export const RENDEZVOUS_TTL_MS = 10 * 60_000;
export const MAX_PEERS_PER_KEY = 32;
export const MAX_ADDRS = 8;
export const MAX_BLOB_BYTES = 32 * 1024;

export interface RendezvousEntry {
  readonly id: string;
  readonly addrs: readonly string[];
  /** The sealed announcement, base64url. */
  readonly blob: string;
}

export interface RendezvousRequest {
  readonly v: 1;
  readonly key: string;
  readonly register?: { readonly blob: string; readonly addrs: readonly string[] };
  readonly want?: boolean;
}

export interface RendezvousReply {
  readonly v: 1;
  readonly peers: readonly RendezvousEntry[];
}

const KEY = /^[a-z0-9]{10,128}$/;
const te = new TextEncoder();
const td = new TextDecoder();

export function isRendezvousRequest(x: unknown): x is RendezvousRequest {
  const r = x as RendezvousRequest | null;
  if (!r || r.v !== 1 || typeof r.key !== 'string' || !KEY.test(r.key)) return false;
  if (r.register !== undefined) {
    const g = r.register;
    if (!g || typeof g.blob !== 'string' || g.blob.length > MAX_BLOB_BYTES * 2 || !Array.isArray(g.addrs) || g.addrs.length > MAX_ADDRS) return false;
    if (!g.addrs.every((a) => typeof a === 'string' && a.length < 512)) return false;
  }
  return true;
}

function isReply(x: unknown): x is RendezvousReply {
  const r = x as RendezvousReply | null;
  return !!r && r.v === 1 && Array.isArray(r.peers) && r.peers.length <= MAX_PEERS_PER_KEY;
}

/**
 * One entry of a reply, held to what a registration is held to (isRendezvousRequest): a real peer id, at most
 * MAX_ADDRS short address strings, and a blob that is canonical base64url. A reply comes from any connected peer,
 * not only an honest node, and callers decode every blob they are handed: one malformed entry used to reach them
 * and throw there, taking the valid entries of the same reply down with it.
 */
export function isRendezvousEntry(x: unknown): x is RendezvousEntry {
  const p = x as RendezvousEntry | null;
  if (!p || typeof p.id !== 'string' || !Array.isArray(p.addrs) || p.addrs.length > MAX_ADDRS) return false;
  if (!p.addrs.every((a) => typeof a === 'string' && a.length < 512)) return false;
  if (typeof p.blob !== 'string' || p.blob.length > MAX_BLOB_BYTES * 2) return false;
  try { peerIdFromString(p.id); base64urlDecode(p.blob); } catch { return false; }
  return true;
}

/** The client side: ask one node who else is under `key`, registering ourselves on the way. */
export class RendezvousClient {
  /** Peers that answered the protocol, and peers that refused it (not asked again this session). */
  readonly servers = new Set<string>();
  private readonly refused = new Set<string>();
  readonly stats = { asked: 0, found: 0 };

  constructor(private readonly node: Libp2p) {}

  /** Connected peers worth asking: known servers first, then peers never asked. */
  candidates(): PeerId[] {
    return this.node.getPeers().filter((p) => !this.refused.has(p.toString()))
      .sort((a, b) => Number(this.servers.has(b.toString())) - Number(this.servers.has(a.toString())));
  }

  async ask(server: PeerId, key: string, register: { blob: Uint8Array; addrs: readonly string[] } | null, timeoutMs = 10_000): Promise<RendezvousEntry[]> {
    const signal = AbortSignal.timeout(timeoutMs);
    let stream: Stream | undefined;
    try {
      stream = await openStream(this.node, server, RENDEZVOUS_PROTOCOL, { signal });
    } catch (err) {
      if ((err as Error).name === 'UnsupportedProtocolError') this.refused.add(server.toString());
      return [];
    }
    this.stats.asked += 1;
    try {
      const lp = lpStream(stream, { maxDataLength: MAX_RENDEZVOUS_FRAME });
      const req: RendezvousRequest = {
        v: 1, key, want: true,
        ...(register ? { register: { blob: base64urlEncode(register.blob), addrs: register.addrs.slice(0, MAX_ADDRS) } } : {}),
      };
      await lp.write(te.encode(JSON.stringify(req)), { signal });
      const reply: unknown = JSON.parse(td.decode((await lp.read({ signal })).subarray()));
      await stream.close().catch(() => undefined);
      if (!isReply(reply)) return [];
      this.servers.add(server.toString());
      const me = this.node.peerId.toString();
      const out = reply.peers.filter((p) => isRendezvousEntry(p) && p.id !== me);
      this.stats.found += out.length;
      // Remember how to reach them, so a dial by peer id works without a DHT walk.
      for (const p of out) {
        try {
          // one unparseable address must not discard the entry's good ones
          const addrs = p.addrs.flatMap((a) => { try { return [multiaddr(a)]; } catch { return []; } });
          if (addrs.length) await this.node.peerStore.merge(peerIdFromString(p.id), { multiaddrs: addrs });
        } catch { /* a bad address from a peer is ignored */ }
      }
      return out;
    } catch {
      stream.abort(new Error('rendezvous failed'));
      return [];
    }
  }
}

export const decodeBlob = (blob: string): Uint8Array => base64urlDecode(blob);
