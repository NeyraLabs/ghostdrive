import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('home.arpa names in dial policy', () => {
  it('a page may not dial a home-network name over wss', () => {
    // home.arpa is the RFC 8375 suffix routers use for the LAN (nas.home.arpa): the same
    // local name as nas.local, spelled with the suffix the old check did not know.
    for (const a of ['/dns4/nas.home.arpa/tcp/443/wss', '/dns4/home.arpa/tcp/443/wss', '/dns/NAS.HOME.ARPA/tcp/443/tls/ws', '/dnsaddr/printer.home.arpa/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including names that merely contain home.arpa', () => {
    expect(pageMayDial(`/dns4/relay.example.com/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/home.arpa.example.com/tcp/443/wss${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/xhome.arpa.example.com/tcp/443/wss${P}`)).toBe(true);
  });
});
