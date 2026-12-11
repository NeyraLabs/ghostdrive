import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('discard-only addresses in dial policy', () => {
  it('a page may not dial the discard-only prefix 100::/64 over wss', () => {
    // 100::/64 blackholes whatever is sent to it; it is not a public relay a certificate
    // covers, but it used to count as a public IPv6.
    for (const ip of ['100::1', '100::dead:beef', '0100:0000:0000:0000:ffff:ffff:ffff:ffff']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches a public IPv6 relay', () => {
    expect(ip6Private('2606:4700::1111')).toBe(false);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
