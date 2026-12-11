import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('a DNS component carrying an IP literal', () => {
  it('is judged as the address it is, not as a name', () => {
    // /dns4/10.0.0.1/… resolves to the LAN address it spells: the name suffix check waved it
    // through, so a page could dial private, loopback and CGNAT addresses over wss by
    // spelling them under a DNS component instead of /ip4/.
    for (const a of [
      '/dns4/10.0.0.1/tcp/443/wss',
      '/dns4/127.0.0.1/tcp/443/wss',
      '/dns/192.168.1.2/tcp/443/tls/ws',
      '/dns6/100.64.0.10/tcp/443/wss',
      '/dnsaddr/172.17.0.1/tcp/443/wss',
      '/dns4/10.0.0.1./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by name or public literal', () => {
    expect(pageMayDial(`/dns4/relay.example.com/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/8.8.8.8/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/localhost/tcp/4370/ws${P}`)).toBe(true);
  });
});
