import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('documentation example domains in dial policy', () => {
  it('a page may not dial example.com, example.net or example.org over wss', () => {
    // example.com, example.net and example.org are reserved for documentation (RFC 6761), as
    // is anything under them: they name no relay, but the suffix check waved them through.
    for (const a of [
      '/dns4/example.com/tcp/443/wss',
      '/dns4/relay.example.com/tcp/443/wss',
      '/dns/relay.example.net/tcp/443/tls/ws',
      '/dns6/relay.example.org/tcp/443/wss',
      '/dnsaddr/relay.example.com/tcp/443/wss',
      '/dns4/RELAY.EXAMPLE.COM./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays by ordinary name', () => {
    for (const a of ['/dns4/relay.ghostdrive.com/tcp/443/wss', '/dns4/example.ghostdrive.com/tcp/443/wss', '/dns4/myexample.com/tcp/443/wss', '/dns4/example.com.ghostdrive.com/tcp/443/wss']) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
  });
});
