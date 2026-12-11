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
/** Peers whose address lookup / direct dial is still in flight, so concurrent streams share one attempt. */
const upgradeOpening = new Set<string>();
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
  if (upgradeOpening.has(id)) return false;
  upgradeOpening.add(id);
  void node.peerStore.get(peer).then((p) => {
    const direct = p.addresses.map((a) => a.multiaddr).filter((m) => m.toString().includes('/webrtc'));
    // No WebRTC address known yet (identify may not have delivered one): that is not an attempt, so it must not
    // burn the retry window — the next stream asks again once an address is known. The lookup is local.
    if (!direct.length) return undefined;
    upgradeTried.set(id, now);
    return node.dial(direct, { signal: AbortSignal.timeout(15_000) });
  }).catch(() => undefined).finally(() => upgradeOpening.delete(id));
  return true;
}

export async function openStream(node: Libp2p, peer: PeerId, protocol: string, options: OpenStreamOptions = {}): Promise<Stream> {
  const open = node.getConnections(peer).filter((c) => c.status === 'open');
  const conn = open.find((c) => c.limits == null) ?? open[0];
  if (conn && conn.limits != null) upgradeDirect(node, peer);
  if (conn) {
    try {
      return await conn.newStream(protocol, { ...options, runOnLimitedConnection: true });
    } catch (err) {
      // The connection died under us: dial again. Anything else (protocol not supported, aborted) is the answer.
      if (conn.status === 'open' || options.signal?.aborted) throw err;
    }
  }
  const stream = await node.dialProtocol(peer, protocol, { ...options, runOnLimitedConnection: true });
  if (node.getConnections(peer).every((c) => c.limits != null)) upgradeDirect(node, peer);
  return stream;
}
