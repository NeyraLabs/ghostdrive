import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('Emercoin names are not public relays', () => {
  it('refuses .bazar, .coin, .emc and .lib names over wss', () => {
    for (const a of [
      '/dns4/relay.bazar/tcp/443/wss',
      '/dns4/relay.coin/tcp/443/wss',
      '/dns4/relay.emc/tcp/443/wss',
      '/dns4/relay.lib/tcp/443/wss',
      '/dns/sub.relay.coin/tcp/443/wss',
      '/dns6/relay.lib/tcp/443/tls/ws',
      '/dnsaddr/relay.emc/tcp/443/wss',
      '/dns4/RELAY.BAZAR./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/bazar.ghostdrive.com/tcp/443/wss',
      '/dns4/coin.ghostdrive.com/tcp/443/wss',
      '/dns4/emc.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.mybazar.com/tcp/443/wss',
      '/dns4/relay.bazar.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
