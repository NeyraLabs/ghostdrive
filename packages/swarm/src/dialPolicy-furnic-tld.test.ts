import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('FurNIC names are not public relays', () => {
  it('refuses .fur names over wss', () => {
    for (const a of [
      '/dns4/relay.fur/tcp/443/wss',
      '/dns/sub.relay.fur/tcp/443/wss',
      '/dns6/relay.fur/tcp/443/tls/ws',
      '/dnsaddr/relay.fur/tcp/443/wss',
      '/dns4/RELAY.FUR./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/fur.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.myfur.com/tcp/443/wss',
      '/dns4/relay.fur.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
