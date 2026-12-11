import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('New Nations names are not public relays', () => {
  it('refuses .ku, .te, .ti and .uu names over wss', () => {
    for (const a of [
      '/dns4/relay.ku/tcp/443/wss',
      '/dns4/relay.te/tcp/443/wss',
      '/dns4/relay.ti/tcp/443/wss',
      '/dns4/relay.uu/tcp/443/wss',
      '/dns/sub.relay.ku/tcp/443/wss',
      '/dns6/relay.ti/tcp/443/tls/ws',
      '/dnsaddr/relay.uu/tcp/443/wss',
      '/dns4/RELAY.TE./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/ku.ghostdrive.com/tcp/443/wss',
      '/dns4/te.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.myku.com/tcp/443/wss',
      '/dns4/relay.ku.example.com/tcp/443/wss',
      '/dns4/relay.kr/tcp/443/wss',
      '/dns4/relay.tr/tcp/443/wss',
      '/dns4/relay.cn/tcp/443/wss',
      '/dns4/relay.sol/tcp/443/wss',
      '/dns4/relay.sns/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
