import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { createLibp2p, type Libp2p } from 'libp2p';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { CloudflaredIncomingMessage, cloudflaredClientIp, isLoopbackIp, networkOf, requestNetwork } from '../clientIp.js';

describe('cloudflaredClientIp', () => {
  it('takes exactly one CF-Connecting-IP that is an IP', () => {
    expect(cloudflaredClientIp(['Host', 'x', 'CF-Connecting-IP', '203.0.113.7'])).toBe('203.0.113.7');
    expect(cloudflaredClientIp(['cf-connecting-ip', ' 2001:DB8::5 '])).toBe('2001:db8::5');
    expect(cloudflaredClientIp(['cf-connecting-ip', '::ffff:198.51.100.4'])).toBe('198.51.100.4');
    expect(cloudflaredClientIp(['cf-connecting-ip', '::ffff:c633:6404'])).toBe('198.51.100.4'); // hex spelling of the mapped address
    expect(cloudflaredClientIp(['cf-connecting-ip', '::FFFF:198.51.100.4'])).toBe('198.51.100.4');
    expect(cloudflaredClientIp(['Host', 'x'])).toBeNull();
    expect(cloudflaredClientIp(['cf-connecting-ip', 'evil.example'])).toBeNull();
    expect(cloudflaredClientIp(['cf-connecting-ip', '203.0.113.7', 'CF-Connecting-IP', '198.51.100.1'])).toBeNull();
  });

  it('knows loopback', () => {
    for (const a of ['127.0.0.1', '127.9.9.9', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:127.0.0.1', '0:0:0:0:0:ffff:127.0.0.1']) expect(isLoopbackIp(a), a).toBe(true);
    for (const a of ['10.0.0.1', '203.0.113.7', '::2', '127.999.1.1', '::ffff:cb00:7109', undefined]) expect(isLoopbackIp(a), String(a)).toBe(false);
  });
});

/** A raw WebSocket upgrade, as cloudflared sends it, so the test can set the header a browser cannot. */
function upgrade(port: number, headers: Record<string, string>): Socket {
  const s = connect(port, '127.0.0.1');
  const lines = ['GET / HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
  s.on('error', () => undefined);
  s.write(`${lines.join('\r\n')}\r\n\r\n`);
  return s;
}

describe('libp2p WebSockets behind cloudflared', () => {
  const nodes: Libp2p[] = [];
  const sockets: Socket[] = [];
  afterAll(async () => { sockets.forEach((s) => s.destroy()); await Promise.all(nodes.map((n) => n.stop())); });

  const listen = async (trust: boolean, seen: string[]): Promise<number> => {
    const node = await createLibp2p({
      addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
      transports: [webSockets(trust ? { http: { IncomingMessage: CloudflaredIncomingMessage } } : {})],
      connectionEncrypters: [noise()], streamMuxers: [yamux()],
      connectionGater: { denyInboundConnection: (c) => { seen.push(c.remoteAddr.toString()); return true; } },
    });
    nodes.push(node);
    return Number(node.getMultiaddrs()[0]!.toString().split('/tcp/')[1]!.split('/')[0]);
  };
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it('the gater sees the CF-Connecting-IP of a tunnelled upgrade, and loopback without one', async () => {
    const seen: string[] = [];
    const port = await listen(true, seen);
    sockets.push(upgrade(port, { 'CF-Connecting-IP': '203.0.113.7' }));
    await until(() => seen.length >= 1);
    sockets.push(upgrade(port, { 'CF-Connecting-IP': '2001:db8:1:2::9' }));
    await until(() => seen.length >= 2);
    sockets.push(upgrade(port, {}));
    await until(() => seen.length >= 3);
    expect(seen[0]).toMatch(/^\/ip4\/203\.0\.113\.7\/tcp\/\d+\/ws$/);
    expect(seen[1]).toMatch(/^\/ip6\/2001:db8:1:2::9\/tcp\/\d+\/ws$/);
    expect(seen[2]).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/ws$/);
  });

  it('ignores the header unless the relay is configured to trust it', async () => {
    const seen: string[] = [];
    const port = await listen(false, seen);
    sockets.push(upgrade(port, { 'CF-Connecting-IP': '203.0.113.7' }));
    await until(() => seen.length >= 1);
    expect(seen[0]).toMatch(/^\/ip4\/127\.0\.0\.1\//);
  });
});

// relay services keyed their budgets on the raw CF-Connecting-IP, so each
// address of one IPv6 /64 had a budget of its own, and they took the header from any peer, not only the local tunnel
describe('the network a request counts against', () => {
  const req = (peer: string, ...headers: string[]) => ({ rawHeaders: headers, socket: { remoteAddress: peer } });
  it('counts an IPv6 client by its /64, however the address is written', () => {
    expect(networkOf('2001:db8:1:2::1')).toBe(networkOf('2001:db8:1:2:ffff:ffff:ffff:7'));
    expect(networkOf('2001:db8::1:2:3:4')).toBe(networkOf('2001:0db8:0000:0000:0001:0002:0003:0004'));
    expect(networkOf('2001:db8::1:2:3:4')).not.toBe(networkOf('2001:db8:0:1::'));
    expect(networkOf('::ffff:198.51.100.4')).toBe(networkOf('198.51.100.4'));
    expect(networkOf('::ffff:c633:6404')).toBe(networkOf('198.51.100.4'));
    expect(networkOf('::FFFF:198.51.100.4')).toBe(networkOf('198.51.100.4'));
    expect(networkOf('198.51.100.4')).not.toBe(networkOf('198.51.100.5'));
    expect(networkOf(networkOf('2001:db8:1:2::1'))).toBe(networkOf('2001:db8:1:2::1'));
  });
  it('takes CF-Connecting-IP only from the local tunnel', () => {
    expect(requestNetwork(req('127.0.0.1', 'CF-Connecting-IP', '2001:db8:1:2::9'))).toBe(networkOf('2001:db8:1:2::1'));
    expect(requestNetwork(req('198.51.100.4', 'CF-Connecting-IP', '203.0.113.9'))).toBe(networkOf('198.51.100.4'));
    expect(requestNetwork(req('127.0.0.1'))).toBe(networkOf('127.0.0.1'));
  });
});
