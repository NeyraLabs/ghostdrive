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
  return /^f[cd][0-9a-f]{0,2}:/.test(l) || /^fe[89ab][0-9a-f]?:/.test(l);
}


/**
 * The IPv4 address a browser reads from a numeric DNS host, in any spelling its URL parser
 * accepts: hex (`0x7f.0.0.1`), octal (`0177.0.0.1`), a single integer (`2130706433`) or a
 * short form (`127.1`) all name 127.0.0.1. Returns the dotted address, '' for a numeric form
 * no browser accepts (`999.1.1.1`, `08.0.0.1`), and null for a host that is not all-numeric.
 */
function numericIp4(host: string): string | null {
  const name = host.endsWith('.') ? host.slice(0, -1) : host;
  const parts = name.split('.');
  if (!parts.every((part) => /^(0x[0-9a-f]*|\d+)$/i.test(part))) return null;
  if (parts.length > 4) return '';
  const nums: number[] = [];
  for (const part of parts) {
    if (/^0x[0-9a-f]+$/i.test(part)) nums.push(parseInt(part, 16));
    else if (/^0[0-7]+$/.test(part)) nums.push(parseInt(part, 8));
    else if (/^(0|[1-9]\d*)$/.test(part)) nums.push(Number(part));
    else return '';
  }
  if (nums.slice(0, -1).some((n) => n > 255)) return '';
  const last = nums[nums.length - 1]!;
  if (last >= 256 ** (5 - nums.length)) return '';
  const tail: number[] = [];
  let rest = last;
  for (let i = 0; i < 5 - nums.length; i++) { tail.unshift(rest % 256); rest = Math.floor(rest / 256); }
  return [...nums.slice(0, -1), ...tail].join('.');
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
    // a numeric host is the IPv4 address the browser parses it as, whatever the spelling
    const numeric = numericIp4(host);
    if (numeric !== null) return numeric !== '' && !ip4Private(numeric);
    return !/(^|\.)(local|lan|internal|localhost)$/i.test(host);
  }
  return false;
}
