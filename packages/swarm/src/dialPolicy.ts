/**
 * Which addresses a peer in a page may dial: the ones a page's Content-Security-Policy lets it open
 * (`connect-src … wss: ws://127.0.0.1:* ws://localhost:*`).
 *
 * The DHT and identify hand the peer every address other nodes announce, LAN, VPN and docker ones included.
 * Dialing those from a page only produced a CSP refusal and a console error each (about 150 a minute measured at
 * idle) and kept the failed sockets alive. So, for WebSocket addresses:
 *   ws   only to 127.0.0.1 and localhost (the person's own node), as the CSP allows;
 *   wss  to names (a relay's certificate is for its name) and public IPs, never to private, link-local, CGNAT
 *        (VPN meshes) or docker ranges, which no certificate covers and the page has no business reaching.
 * Addresses without a WebSocket hop (WebRTC through a relay goes over the relay's wss, which is checked) pass.
 */

const IP4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Private, loopback, link-local, CGNAT (VPN meshes), unspecified and multicast IPv4 ranges. */
export function ip4Private(ip: string): boolean {
  const m = IP4.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/** Loopback, unique-local, link-local, unspecified and IPv4-mapped private IPv6. */
export function ip6Private(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l === '::' || l === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(l);
  if (mapped) return ip4Private(mapped[1]!);
  // IETF protocol assignments: PCP/TURN/DNS-SD anycast (2001:1::1-3), AMT (2001:3::/32),
  // AS112 (2001:4:112::/48, 2620:4f:8000::/48) and drone-ID tags (2001:30::/28) — none is a relay
  if (/^2001:0{0,3}1(?:::(?:0{0,3}[123])|:(?:0{1,4}:){5}0{0,3}[123])$/.test(l)
    || /^2001:0{0,3}3:/.test(l) || /^2001:0{0,3}4:0?112:/.test(l)
    || /^2620:0?4f:8000:/.test(l) || /^2001:0{0,2}3[0-9a-f]:/.test(l)) return true;
  return /^f[cd][0-9a-f]{0,2}:/.test(l) || /^fe[89ab][0-9a-f]?:/.test(l);
}

/** True when the page may open this multiaddr (string form). */
export function pageMayDial(addr: string): boolean {
  const parts = addr.split('/');
  // the first WebSocket hop decides: /<proto>/<host>/tcp/<port>/(ws|wss|tls/ws)
  const wsAt = parts.findIndex((p) => p === 'ws' || p === 'wss');
  if (wsAt < 0) return true;
  const proto = parts[1];
  const host = parts[2] ?? '';
  const secure = parts[wsAt] === 'wss' || parts[wsAt - 1] === 'tls';
  if (!secure) {
    // the CSP lists ws://127.0.0.1:* and ws://localhost:* only
    return (proto === 'ip4' && host === '127.0.0.1') || ((proto === 'dns' || proto === 'dns4' || proto === 'dns6') && host === 'localhost');
  }
  if (proto === 'ip4') return !ip4Private(host);
  if (proto === 'ip6') return !ip6Private(host);
  if (proto === 'dns' || proto === 'dns4' || proto === 'dns6' || proto === 'dnsaddr') return !/(^|\.)(local|lan|internal|localhost)$/i.test(host);
  return false;
}
