import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('Lokinet names are not public relays', () => {
  it('refuses .loki and .snode names over wss', () => {
    for (const a of [
      '/dns4/relay.loki/tcp/443/wss',
      '/dns4/relay.snode/tcp/443/wss',
      '/dns/sub.relay.loki/tcp/443/wss',
      '/dns6/relay.snode/tcp/443/tls/ws',
      '/dnsaddr/relay.loki/tcp/443/wss',
      '/dns4/RELAY.LOKI./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/loki.ghostdrive.com/tcp/443/wss',
      '/dns4/snode.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.myloki.com/tcp/443/wss',
      '/dns4/relay.loki.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
