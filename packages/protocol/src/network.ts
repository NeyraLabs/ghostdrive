/**
 * Public Ghostdrive relays: the first addresses a device dials when nothing else is configured.
 * A relay carries handshakes, WebRTC signalling and the data of browsers whose direct connection fails; it only ever
 * sees ciphertext and opaque DHT keys. More relays are added here as they come up; a device keeps every one alive.
 */
export const PUBLIC_RELAYS: readonly string[] = Object.freeze([
  // A relay node reached through a tunnel.
  '/dns4/relay.ghostdrive.com/tcp/443/tls/ws/p2p/12D3KooWRBGumkWJ6AkHZKQ2RpNob6uakHfR9r5eP4PTBuwadUgN',
  // A relay run as a container on another network: the network does not hang on one machine.
  '/dns4/ghostdrive-relay2.neyralabs.workers.dev/tcp/443/tls/ws/p2p/12D3KooWDcsn7WkcKeg2hcG7yXRANcz14hR86wQE6TfPSbynEqaT',
]);

/** Bootstrap list from a comma-separated setting: empty → the public relays, "off" → none, otherwise exactly that. */
export function bootstrapFrom(setting: string | undefined): string[] {
  const v = (setting ?? '').trim();
  if (v === 'off') return [];
  if (!v) return [...PUBLIC_RELAYS];
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}
