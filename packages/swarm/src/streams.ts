/**
 * Opening a protocol stream to a peer we may only reach through a relay.
 *
 * libp2p's dialProtocol(peerId) reuses an open connection only when it is unlimited. A relayed circuit is limited,
 * so every request to a peer behind a relay dialled a fresh circuit through the relay; the duplicate was then
 * aborted ("Duplicate multiaddr connection" / "Remote closed connection during opening"), and the bursts of
 * inbound circuits from the relay's address tripped the peer's per-host inbound rate limit, so later dials hung
 * until the noise handshake timed out. Here a request rides the connection we already have, relayed or not.
 */

import type { Libp2p, PeerId, Stream } from '@libp2p/interface';

export interface OpenStreamOptions {
  readonly signal?: AbortSignal;
}

/** A stream for `protocol` on an open connection to `peer` (direct first), dialling only when there is none. */
/** Peers we tried to reach directly, and when: one try per peer every UPGRADE_EVERY_MS. */
const upgradeTried = new Map<string, number>();
const UPGRADE_EVERY_MS = 5 * 60_000;

/**
 * After a stream over a relayed (limited) connection, try once in the background to reach the peer directly: a
 * browser over WebRTC (the relay only signals), a node by DCUtR hole punching (its own service). The relayed connection
 * keeps working meanwhile; the next stream takes the direct one when it exists (openStream prefers unlimited).
 */
export function upgradeDirect(node: Libp2p, peer: PeerId, now = Date.now()): boolean {
  const id = peer.toString();
  const tried = upgradeTried.get(id);
  if (tried !== undefined && now - tried < UPGRADE_EVERY_MS) return false;
  if (node.getConnections(peer).some((c) => c.status === 'open' && c.limits == null)) return false;
  upgradeTried.set(id, now);
  void node.peerStore.get(peer).then((p) => {
    const direct = p.addresses.map((a) => a.multiaddr).filter((m) => m.toString().includes('/webrtc'));
    if (direct.length) return node.dial(direct, { signal: AbortSignal.timeout(15_000) });
    return undefined;
  }).catch(() => undefined);
  return true;
}

export async function openStream(node: Libp2p, peer: PeerId, protocol: string, options: OpenStreamOptions = {}): Promise<Stream> {
  const open = node.getConnections(peer).filter((c) => c.status === 'open')
    .sort((a, b) => Number(a.limits != null) - Number(b.limits != null)); // direct first
  let lastError: unknown;
  let died = false;
  for (const conn of open) {
    if (conn.limits != null) upgradeDirect(node, peer);
    try {
      return await conn.newStream(protocol, { ...options, runOnLimitedConnection: true });
    } catch (err) {
      // An abort, or the peer not speaking the protocol, is the answer on every connection. Anything else
      // (a stream limit, a relayed circuit refusing) may be this connection only: try the next open one.
      if (options.signal?.aborted || (err as Error).name === 'UnsupportedProtocolError') throw err;
      lastError = err;
      if (conn.status !== 'open') died = true;
    }
  }
  // Every open connection refused and none died under us: dialling again would reuse one of them.
  if (open.length > 0 && !died) throw lastError;
  const stream = await node.dialProtocol(peer, protocol, { ...options, runOnLimitedConnection: true });
  if (node.getConnections(peer).every((c) => c.limits != null)) upgradeDirect(node, peer);
  return stream;
}
