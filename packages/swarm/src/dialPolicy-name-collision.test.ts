import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('name-collision names in dial policy', () => {
  it('a page may not dial a .corp, .home or .mail name over wss', () => {
    // .corp, .home and .mail are the name-collision strings ICANN deferred indefinitely:
    // private networks resolve them locally to LAN hosts, they are not delegated in the public
    // DNS and no certificate covers them, but the suffix check waved them through as relays.
    for (const a of [
      '/dns4/relay.corp/tcp/443/wss',
      '/dns4/nas.home/tcp/443/wss',
      '/dns/relay.mail/tcp/443/tls/ws',
      '/dns6/printer.home/tcp/443/wss',
      '/dnsaddr/relay.corp/tcp/443/wss',
      '/dns4/NAS.HOME./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by ordinary name', () => {
    for (const a of ['/dns4/relay.ghostdrive.com/tcp/443/wss', '/dns4/corp.ghostdrive.com/tcp/443/wss', '/dns4/home.ghostdrive.com/tcp/443/wss', '/dns4/mail.ghostdrive.com/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
  });
});
