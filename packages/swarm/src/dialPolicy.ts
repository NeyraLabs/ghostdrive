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

/** The eight groups of an IPv6 literal (a zone suffix, `fe80::1%eth0`, is judged by its address), or null. */
function ip6Groups(ip: string): number[] | null {
  const halves = ip.split('%')[0]!.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const parts = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (!parts.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return parts.map((g) => parseInt(g, 16));
}

/** Loopback, unique-local, link-local, unspecified and IPv4-mapped private IPv6. */
export function ip6Private(ip: string): boolean {
  const l = ip.toLowerCase();
  // loopback and unspecified in any spelling (`0:0:0:0:0:0:0:1`, `0::1`, `::0001`), not only `::1` and `::`
  const groups = ip6Groups(l);
  if (groups && groups.slice(0, 7).every((g) => g === 0) && groups[7]! <= 1) return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(l);
  if (mapped) return ip4Private(mapped[1]!);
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
  if (proto === 'dns' || proto === 'dns4' || proto === 'dns6' || proto === 'dnsaddr') {
    // a DNS component carrying an IPv6 literal is judged by that address, not by its (absent) name suffix
    const literal = host.replace(/^\[(.*)\]$/, '$1');
    if (literal.includes(':')) return !ip6Private(literal);
    return !/(^|\.)(local|lan|internal|localhost)$/i.test(host);
  }
  return false;
}
