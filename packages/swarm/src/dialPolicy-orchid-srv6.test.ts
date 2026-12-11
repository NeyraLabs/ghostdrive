import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('ORCHID and SRv6 identifier addresses in dial policy', () => {
  it('a page may not dial ORCHID or ORCHIDv2 identifiers over wss', () => {
    // 2001:10::/28 (ORCHID) and 2001:20::/28 (ORCHIDv2) are non-routable cryptographic
    // identifiers, not hosts; they used to count as public IPv6 addresses.
    for (const ip of ['2001:10::1', '2001:1f::1', '2001:20::1', '2001:2f:ffff::1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('a page may not dial SRv6 segment identifiers over wss', () => {
    // 5f00::/16 holds SRv6 segment identifiers, not relay hosts a certificate covers.
    for (const ip of ['5f00::1', '5f00:1234::1']) {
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
