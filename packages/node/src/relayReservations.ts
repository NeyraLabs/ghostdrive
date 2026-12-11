/**
 * Relay reservations, sized for the public relay.
 *
 * libp2p's circuit relay server (circuit-relay-v2 4.2.x) frees a reservation only when its TTL runs out, never when
 * the peer goes away. On those defaults (128 slots, 2 hours) a public relay fills its table with short-lived peers
 * (a soak test made ~230 in 2 hours) and refuses new devices until slots expire.
 *
 *  - more slots and a shorter TTL on a public relay (PUBLIC_RELAY_RESERVATIONS); a device refreshes its reservation
 *    5 minutes before expiry (the client's REFRESH_TIMEOUT), so a live device never lapses with a 30-minute TTL;
 *  - a reservation is released when its peer has had no connection here for a grace period (releaseOnDisconnect),
 *    so a peer that leaves gives its slot back in minutes instead of holding it for the whole TTL.
 *
 * There is deliberately no per-address reservation limit: every client of a relay behind cloudflared arrives through
 * cloudflared from 127.0.0.1, so a per-IP bucket would put the whole network in one.
 */
import type { Libp2p, PeerId } from '@libp2p/interface';

const minute = 60_000;

/** Reservations on a node that announces public addresses (a relay for the network). */
export const PUBLIC_RELAY_RESERVATIONS = Object.freeze({
  /** About 2.8 KB of state per reservation (measured: 2,048 = 5.7 MB); the connection behind it is the real cost, capped separately. */
  maxReservations: 2048,
  /** The client refreshes 5 minutes before expiry, so 30 minutes means one refresh every 25 minutes per device. */
  reservationTtl: 30 * minute,
});

/** Reservations on an ordinary node: a home node is a relay of last resort, never a free relay for strangers. */
export const NODE_RELAY_RESERVATIONS = Object.freeze({ maxReservations: 128, reservationTtl: 30 * minute });

/** Connection cap for a public relay: every device holding a reservation keeps one connection open to it. */
export const PUBLIC_RELAY_MAX_CONNECTIONS = 2600;

/** How long a peer may be gone before its reservation is released (a reconnect inside this keeps the slot). */
export const RESERVATION_GRACE_MS = 2 * minute;

interface ReservationEntry { readonly signal?: { clear?: () => void } }
interface ReservationMap { get(peer: PeerId): ReservationEntry | undefined; delete(peer: PeerId): unknown; readonly size: number }

/** The relay server's live reservation table, or null when this node runs no relay server. */
export function reservationTable(libp2p: Libp2p): ReservationMap | null {
  const relay = (libp2p.services as Record<string, unknown>).relay as { reservations?: ReservationMap } | undefined;
  return relay?.reservations ?? null;
}

/**
 * Releases the reservation of a peer that has had no connection to this node for `graceMs`. Returns a function that
 * stops watching and clears pending timers.
 */
export function releaseOnDisconnect(libp2p: Libp2p, graceMs = RESERVATION_GRACE_MS): () => void {
  const table = reservationTable(libp2p);
  if (!table) return () => undefined;
  // An unusable grace (NaN, negative, infinite) would make setTimeout fire in ~1 ms and release the slot at once.
  const grace = Number.isFinite(graceMs) && graceMs >= 0 ? Math.min(graceMs, 2_147_483_647) : RESERVATION_GRACE_MS;
  const pending = new Map<string, NodeJS.Timeout>();
  const cancel = (id: string): void => {
    const t = pending.get(id);
    if (t) { clearTimeout(t); pending.delete(id); }
  };
  const onDisconnect = (e: CustomEvent<PeerId>): void => {
    const peer = e.detail;
    const id = peer.toString();
    if (!table.get(peer)) return;
    cancel(id);
    const t = setTimeout(() => {
      pending.delete(id);
      if (libp2p.getConnections(peer).length > 0) return;
      const r = table.get(peer);
      if (!r) return;
      r.signal?.clear?.();
      table.delete(peer);
    }, grace);
    t.unref?.();
    pending.set(id, t);
  };
  const onConnect = (e: CustomEvent<PeerId>): void => cancel(e.detail.toString());
  libp2p.addEventListener('peer:disconnect', onDisconnect);
  libp2p.addEventListener('peer:connect', onConnect);
  return () => {
    libp2p.removeEventListener('peer:disconnect', onDisconnect);
    libp2p.removeEventListener('peer:connect', onConnect);
    for (const t of pending.values()) clearTimeout(t);
    pending.clear();
  };
}
