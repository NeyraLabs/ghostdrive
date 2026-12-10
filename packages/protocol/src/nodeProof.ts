/**
 * Before a client sends a node's API token to an address on this computer, the listener proves it holds the token
 * (packages/node/src/api.ts `nodeProofAt`): HMAC-SHA256(token, "ghostdrive-node-proof/v2\n<ip>:<port>\n<nonce>"), the
 * address being the one the request arrived on. The client dials one canonical address and checks the proof names
 * exactly that one, so a program on another loopback address (::1 beside 127.0.0.1, or 127.0.0.1 beside a node on
 * 0.0.0.0) cannot relay the nonce to the true node and pass its answer on. WebCrypto only: the window,
 * the SDK and Node all have it.
 */

/** A loopback URL as the one address it reaches, or null when it is not on this computer. */
export function loopbackTarget(url: string): { readonly base: string; readonly address: string } | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  let ip: string | null = null;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::' || h === '::ffff:0:0' || h === '::ffff:0.0.0.0') ip = '127.0.0.1';
  else if (/^127(\.\d{1,3}){3}$/.test(h)) ip = h;
  else if (h === '::1') ip = '::1';
  else {
    const mapped = /^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|7f([0-9a-f]{2}):([0-9a-f]{1,4}))$/.exec(h);
    if (mapped) {
      if (mapped[1]) ip = mapped[1].startsWith('127.') ? mapped[1] : null;
      else { const lo = parseInt(mapped[3]!, 16); ip = `127.${parseInt(mapped[2]!, 16)}.${lo >> 8}.${lo & 255}`; }
    }
  }
  if (!ip) return null;
  const host = ip.includes(':') ? `[${ip}]` : ip;
  return { base: `${u.protocol}//${host}:${port}${u.pathname.replace(/\/+$/, '')}`, address: `${host}:${port}` };
}

/**
 * This computer's node from its repository config (`apiHost`, `apiPort`), as the one address its proof names. The
 * "any" addresses and localhost dial 127.0.0.1 (the daemon binds localhost as 127.0.0.1 too); a bind address set to
 * one of this Mac's own LAN or VPN IPs stays that IP, written as the node's socket writes it (IPv4-mapped as
 * IPv4, IPv6 compressed and bracketed, no zone). Unlike a URL typed for a remote node, this one is always proved.
 * A hostname cannot match the IP the node signs, so it fails closed.
 */
export function localNodeTarget(apiHost: string | undefined, apiPort: number | undefined): { readonly base: string; readonly address: string } {
  let h = (apiHost ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '');
  if (!h || h === '0.0.0.0' || h === '::' || h === 'localhost' || h.endsWith('.localhost')) h = '127.0.0.1';
  h = h.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  if (h.includes(':')) {
    try { h = new URL(`http://[${h}]/`).hostname.replace(/^\[|\]$/g, ''); } catch { /* not an address: fails the proof */ }
    const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (m) { const a = parseInt(m[1]!, 16), b = parseInt(m[2]!, 16); h = `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  }
  if (h === '0.0.0.0' || h === '::') h = '127.0.0.1'; // an "any" address respelled (IPv4-mapped or expanded) dials loopback too
  const host = h.includes(':') ? `[${h}]` : h;
  const port = String(apiPort ?? 5369);
  return { base: `http://${host}:${port}`, address: `${host}:${port}` };
}

/** The address the daemon binds for `apiHost`: localhost as 127.0.0.1, the address every client dials and proves. */
export const nodeBindHost = (apiHost: string): string => (/^localhost\.?$|\.localhost\.?$/i.test(apiHost.trim()) ? '127.0.0.1' : apiHost);

const hex = (b: ArrayBuffer | Uint8Array): string => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

/** What the true node answers for this nonce on this address. */
export async function expectedNodeProofAt(token: string, nonce: string, address: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`ghostdrive-node-proof/v2\n${address}\n${nonce}`)));
}

/**
 * Asks the listener at a loopback target to prove it holds `token` on exactly that address. Sends a nonce only.
 * 'down' when nothing answers, 'mismatch' when something answers but not as the node (or an older node with no v2).
 */
export async function proveLoopbackNode(target: { readonly base: string; readonly address: string }, token: string, f: typeof fetch = fetch, signal?: AbortSignal): Promise<'ok' | 'down' | 'mismatch'> {
  if (!token) return 'mismatch';
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const timeout = AbortSignal.timeout(3000);
  let r: Response;
  try {
    r = await f(`${target.base}/v1/proof?nonce=${nonce}`, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch { return 'down'; }
  try {
    if (!r.ok) return 'mismatch';
    const proof = ((await r.json()) as { proofAt?: unknown }).proofAt;
    const got = typeof proof === 'string' ? proof : '';
    const want = await expectedNodeProofAt(token, nonce, target.address);
    let diff = got.length ^ want.length;
    for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i) || 0) ^ want.charCodeAt(i);
    return diff === 0 ? 'ok' : 'mismatch';
  } catch { return 'mismatch'; }
}
