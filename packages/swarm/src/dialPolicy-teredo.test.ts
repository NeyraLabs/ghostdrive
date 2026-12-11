import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('Teredo addresses in dial policy', () => {
  it('a page may not dial the Teredo prefix 2001::/32 over wss', () => {
    // Teredo embeds a tunnel server's IPv4 and an obfuscated client endpoint behind NAT; it is
    // not a public relay a certificate covers, but it used to count as a public IPv6.
    for (const ip of ['2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0000:0000:0000:0000:0000:0000:0001']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches public IPv6 relays, including other 2001:: addresses', () => {
    for (const ip of ['2001:4860:4860::8888', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
  });
});
