import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('.arpa names in dial policy', () => {
  it('a page may not dial an infrastructure .arpa name over wss', () => {
    // .arpa is infrastructure space (reverse mapping, resolver.arpa, service.arpa): no public
    // relay is delegated under it and no certificate covers it, but the suffix check waved it
    // through as a relay name.
    for (const a of [
      '/dns4/relay.arpa/tcp/443/wss',
      '/dns4/1.0.0.127.in-addr.arpa/tcp/443/wss',
      '/dns/1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.ip6.arpa/tcp/443/tls/ws',
      '/dns6/resolver.arpa/tcp/443/wss',
      '/dnsaddr/service.arpa/tcp/443/wss',
      '/dns4/RELAY.ARPA./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by ordinary name', () => {
    for (const a of ['/dns4/relay.ghostdrive.com/tcp/443/wss', '/dns4/arpa.ghostdrive.com/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
  });
});
