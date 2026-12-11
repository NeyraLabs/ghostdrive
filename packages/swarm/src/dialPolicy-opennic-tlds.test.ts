import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('OpenNIC alternative-root names are not public relays', () => {
  it('refuses OpenNIC names over wss', () => {
    for (const a of [
      '/dns4/relay.bbs/tcp/443/wss',
      '/dns4/relay.chan/tcp/443/wss',
      '/dns4/relay.cyb/tcp/443/wss',
      '/dns4/relay.dyn/tcp/443/wss',
      '/dns4/relay.geek/tcp/443/wss',
      '/dns4/relay.gopher/tcp/443/wss',
      '/dns4/relay.indy/tcp/443/wss',
      '/dns4/relay.libre/tcp/443/wss',
      '/dns4/relay.neo/tcp/443/wss',
      '/dns4/relay.null/tcp/443/wss',
      '/dns4/relay.o/tcp/443/wss',
      '/dns4/relay.oss/tcp/443/wss',
      '/dns4/relay.oz/tcp/443/wss',
      '/dns4/relay.parody/tcp/443/wss',
      '/dns4/relay.pirate/tcp/443/wss',
      '/dns/sub.relay.geek/tcp/443/wss',
      '/dns6/relay.pirate/tcp/443/tls/ws',
      '/dnsaddr/relay.libre/tcp/443/wss',
      '/dns4/RELAY.PIRATE./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/geek.ghostdrive.com/tcp/443/wss',
      '/dns4/pirate.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.mygeek.com/tcp/443/wss',
      '/dns4/relay.geek.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
