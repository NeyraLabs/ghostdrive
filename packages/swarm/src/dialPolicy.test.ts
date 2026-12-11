import { describe, expect, it } from 'vitest';
import { ip4Private, ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('what a page may dial (a page’s connect-src)', () => {
  it('reaches the person’s own node over ws on 127.0.0.1 or localhost only', () => {
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/localhost/tcp/4370/ws${P}`)).toBe(true);
    for (const a of ['/ip4/127.0.0.2/tcp/4370/ws', '/ip6/::1/tcp/4370/ws', '/ip4/10.55.0.3/tcp/4370/ws', '/ip4/8.8.8.8/tcp/80/ws', '/dns4/relay.ghostdrive.com/tcp/80/ws']) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('reaches public relays over wss, never LAN, VPN or docker ranges', () => {
    expect(pageMayDial(`/dns4/relay.ghostdrive.com/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/relay.ghostdrive.com/tcp/443/tls/ws${P}`)).toBe(true);
    expect(pageMayDial(`/ip4/203.0.113.9/tcp/443/wss${P}`)).toBe(true);
    for (const a of ['/ip4/10.55.0.4/tcp/443/wss', '/ip4/100.64.0.10/tcp/443/wss', '/ip4/172.17.0.1/tcp/443/wss', '/ip4/192.168.1.2/tcp/443/tls/ws', '/ip6/fd7a:115c:a1e0::1/tcp/443/wss', '/dns4/nas.local/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('judges a relayed WebRTC address by its relay hop', () => {
    expect(pageMayDial(`/dns4/relay.ghostdrive.com/tcp/443/wss${P}/p2p-circuit/webrtc/p2p/12D3KooWOther`)).toBe(true);
    expect(pageMayDial(`/ip4/100.64.0.11/tcp/4370/ws${P}/p2p-circuit/webrtc/p2p/12D3KooWOther`)).toBe(false);
    expect(pageMayDial(`/p2p-circuit/webrtc${P}`)).toBe(true);
  });

  it('knows the private ranges', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '100.64.0.1', '100.127.255.255', '169.254.1.1', '172.16.0.1', '172.31.0.1', '192.168.0.1', '0.0.0.0', '239.1.1.1']) expect(ip4Private(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '100.128.0.1', '172.32.0.1', '203.0.113.9']) expect(ip4Private(ip), ip).toBe(false);
    for (const ip of ['::1', 'fd00::1', 'fc12::1', 'fe80::1', '::ffff:10.0.0.1']) expect(ip6Private(ip), ip).toBe(true);
    expect(ip6Private('2606:4700::1111')).toBe(false);
    // loopback and unspecified respelled are still loopback and unspecified
    for (const ip of ['0:0:0:0:0:0:0:1', '0::1', '::0001', '0:0:0:0:0:0:0:0', '0::']) expect(ip6Private(ip), ip).toBe(true);
  });

  it('judges a private IPv6 literal under a DNS component, or respelled as loopback, by its address', () => {
    for (const a of [
      '/dns6/::1/tcp/443/wss', '/dns/fd00::1/tcp/443/wss', '/dnsaddr/fe80::1/tcp/443/wss',
      '/dns6/[::1]/tcp/443/wss', '/dns6/::ffff:10.0.0.1/tcp/443/wss',
      '/ip6/0:0:0:0:0:0:0:1/tcp/443/wss', '/ip6/0::1/tcp/443/wss', '/ip6/0:0:0:0:0:0:0:0/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
    expect(pageMayDial(`/dns6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
