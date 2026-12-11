import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('IPv4-compatible addresses in dial policy', () => {
  it('judges the ::/96 prefix by the IPv4 it embeds', () => {
    // ::a00:1 is 10.0.0.1 under the IPv4-compatible prefix (::10.0.0.1 dotted). It used to
    // count as a public IPv6, so a page could dial LAN, loopback and CGNAT addresses over
    // wss by spelling them under ::/96 instead of /ip4/.
    for (const ip of ['::a00:1', '::7f00:1', '::10.0.0.1', '::c0a8:101', '0:0:0:0:0:0:a00:1', '::6440:a']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches a public embedded address and a public IPv6', () => {
    expect(ip6Private('::808:808')).toBe(false);
    expect(pageMayDial(`/ip6/::808:808/tcp/443/wss${P}`)).toBe(true);
    expect(ip6Private('2606:4700::1111')).toBe(false);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
