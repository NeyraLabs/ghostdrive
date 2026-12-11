import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('alternative naming systems are not public relays', () => {
  it('refuses .i2p, .bit and .eth names over wss', () => {
    for (const a of [
      '/dns4/relay.i2p/tcp/443/wss',
      '/dns4/relay.bit/tcp/443/wss',
      '/dns4/relay.eth/tcp/443/wss',
      '/dns/sub.relay.i2p/tcp/443/wss',
      '/dns6/relay.bit/tcp/443/tls/ws',
      '/dnsaddr/relay.eth/tcp/443/wss',
      '/dns4/RELAY.ETH./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/eth.ghostdrive.com/tcp/443/wss',
      '/dns4/bit.ghostdrive.com/tcp/443/wss',
      '/dns4/i2p.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.myeth.com/tcp/443/wss',
      '/dns4/relay.eth.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
