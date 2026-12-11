import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('special-use names in dial policy', () => {
  it('a page may not dial a special-use name over wss', () => {
    for (const a of [
      '/dns4/relay.alt/tcp/443/wss',
      '/dns4/relay.example/tcp/443/wss',
      '/dns/relay.invalid/tcp/443/tls/ws',
      '/dns6/relay.onion/tcp/443/wss',
      '/dnsaddr/relay.test/tcp/443/wss',
      '/dns4/RELAY.TEST./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by ordinary name', () => {
    for (const a of ['/dns4/relay.ghostdrive.com/tcp/443/wss', '/dns4/test.ghostdrive.com/tcp/443/wss', '/dns4/onion.ghostdrive.com/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
  });
});
