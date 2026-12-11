import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('single-label DNS names in dial policy', () => {
  it('a page may not dial a LAN or search-domain name over wss', () => {
    // router / nas / printer resolve through the local resolver to LAN hosts, and no
    // certificate covers a single label: the suffix check waved them through as relays.
    for (const a of [
      '/dns4/router/tcp/443/wss',
      '/dns/nas/tcp/443/wss',
      '/dns6/printer/tcp/443/tls/ws',
      '/dnsaddr/relay/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by fully-qualified name, and the own node over ws', () => {
    expect(pageMayDial(`/dns4/relay.example.com/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/8.8.8.8/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/localhost/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
  });
});
