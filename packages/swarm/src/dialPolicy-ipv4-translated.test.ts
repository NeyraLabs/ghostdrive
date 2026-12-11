import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('IPv4-translated addresses in dial policy', () => {
  it('judges the ::ffff:0:0/96 prefix by the IPv4 it embeds', () => {
    // ::ffff:0:a00:1 is 10.0.0.1 in the SIIT translated spelling. It is not the mapped form
    // (::ffff:a00:1, ffff one group later) the policy already knew, so it counted as a public
    // IPv6 and a page could dial LAN, loopback and CGNAT addresses over wss through it.
    for (const ip of ['::ffff:0:a00:1', '::ffff:0:7f00:1', '::ffff:0:10.0.0.1', '0:0:0:0:ffff:0:c0a8:101', '::ffff:0:6440:a']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches a public embedded address and a public IPv6', () => {
    expect(ip6Private('::ffff:0:808:808')).toBe(false);
    expect(pageMayDial(`/ip6/::ffff:0:808:808/tcp/443/wss${P}`)).toBe(true);
    expect(ip6Private('2606:4700::1111')).toBe(false);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
