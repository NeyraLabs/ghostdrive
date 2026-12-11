import { describe, expect, it } from 'vitest';
import { pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('Unstoppable Domains names are not public relays', () => {
  it('refuses Unstoppable Domains names over wss', () => {
    for (const a of [
      '/dns4/relay.888/tcp/443/wss',
      '/dns4/relay.anime/tcp/443/wss',
      '/dns4/relay.binanceus/tcp/443/wss',
      '/dns4/relay.bitcoin/tcp/443/wss',
      '/dns4/relay.blockchain/tcp/443/wss',
      '/dns4/relay.crypto/tcp/443/wss',
      '/dns4/relay.dao/tcp/443/wss',
      '/dns4/relay.go/tcp/443/wss',
      '/dns4/relay.hi/tcp/443/wss',
      '/dns4/relay.klever/tcp/443/wss',
      '/dns4/relay.kresus/tcp/443/wss',
      '/dns4/relay.manga/tcp/443/wss',
      '/dns4/relay.nft/tcp/443/wss',
      '/dns4/relay.polygon/tcp/443/wss',
      '/dns4/relay.wallet/tcp/443/wss',
      '/dns4/relay.x/tcp/443/wss',
      '/dns4/relay.zil/tcp/443/wss',
      '/dns/sub.relay.crypto/tcp/443/wss',
      '/dns6/relay.x/tcp/443/tls/ws',
      '/dnsaddr/relay.wallet/tcp/443/wss',
      '/dns4/RELAY.CRYPTO./tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(false);
    }
  });

  it('still reaches public relays, including those labels as subdomains', () => {
    for (const a of [
      '/dns4/relay.ghostdrive.com/tcp/443/wss',
      '/dns4/888.ghostdrive.com/tcp/443/wss',
      '/dns4/anime.ghostdrive.com/tcp/443/wss',
      '/dns4/binanceus.ghostdrive.com/tcp/443/wss',
      '/dns4/relay.my888.com/tcp/443/wss',
      '/dns4/relay.888.example.com/tcp/443/wss',
    ]) {
      expect(pageMayDial(a + P), a).toBe(true);
    }
    expect(pageMayDial(`/ip4/127.0.0.1/tcp/4370/ws${P}`)).toBe(true);
    expect(pageMayDial(`/dns4/nas.local/tcp/443/wss${P}`)).toBe(false);
  });
});
