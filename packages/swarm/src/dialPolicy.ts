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

/** The eight groups of an IPv6 literal (a dotted IPv4 tail counts as two, a zone suffix is judged by its address), or null. */
function ip6Groups(l: string): number[] | null {
  let addr = l.split('%')[0]!;
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((x) => x > 255)) return null;
    addr = `${addr.slice(0, dotted.index)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array(missing).fill('0'), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : Number.NaN));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Loopback, unique-local, link-local, unassigned protocol-assignment, unspecified and IPv4-mapped private IPv6. */
export function ip6Private(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l === '::' || l === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(l);
  if (mapped) return ip4Private(mapped[1]!);
  const g = ip6Groups(l);
  // 2001::/23 is reserved for IETF protocol assignments (RFC 2928): the registry marks it not a
  // valid destination and not globally reachable unless a more specific allocation allows it.
  // The named allocations inside it (Teredo, the anycast /128s, benchmarking, AMT, AS112,
  // ORCHID/ORCHIDv2 and drone-ID tags) are not ordinary relays either; everything else in the
  // block, the former LISP EID space 2001:5::/32 included, is unassigned, so no public relay
  // answers there and no certificate covers it.
  if (g && g[0] === 0x2001 && g[1]! <= 0x01ff) {
    const named = g[1] === 0
      || (g[1] === 1 && g.slice(2, 7).every((x) => x === 0) && g[7]! >= 1 && g[7]! <= 3)
      || (g[1] === 2 && g[2] === 0) || g[1] === 3 || (g[1] === 4 && g[2] === 0x112)
      || (g[1]! >= 0x10 && g[1]! <= 0x3f);
    if (!named) return true;
  }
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
