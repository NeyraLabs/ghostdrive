import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('6to4 addresses in dial policy', () => {
  it('judges 2002::/16 by the IPv4 embedded in its next 32 bits', () => {
    // 2002:0a00:0001:: is 10.0.0.1's 6to4 prefix and 2002:7f00:0001:: loopback's. They used
    // to count as public IPv6, so a page could dial LAN, loopback and CGNAT addresses over
    // wss by spelling them as a 6to4 site.
    for (const ip of ['2002:a00:1::1', '2002:7f00:1::1', '2002:c0a8:101::1', '2002:6440:a::1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches a public embedded address and a public IPv6', () => {
    expect(ip6Private('2002:808:808::1')).toBe(false);
    expect(pageMayDial(`/ip6/2002:808:808::1/tcp/443/wss${P}`)).toBe(true);
    expect(ip6Private('2606:4700::1111')).toBe(false);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
