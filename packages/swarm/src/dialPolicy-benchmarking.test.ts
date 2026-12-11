import { describe, expect, it } from 'vitest';
import { ip4Private, ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('benchmarking ranges in dial policy', () => {
  it('a page may not dial the IPv4 benchmarking range 198.18.0.0/15 over wss', () => {
    // 198.18.0.0/15 is reserved for benchmarking labs, like the CGNAT range the policy already
    // refuses: no certificate covers it and a page has no business reaching it, but it used to
    // count as a public IPv4.
    for (const ip of ['198.18.0.1', '198.19.255.254']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
    for (const ip of ['198.17.0.1', '198.20.0.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
  });

  it('a page may not dial the IPv6 benchmarking range 2001:2::/48 over wss', () => {
    for (const ip of ['2001:2::1', '2001:2:0:ffff::1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
    expect(ip6Private('2606:4700::1111')).toBe(false);
    expect(pageMayDial(`/ip6/2606:4700::1111/tcp/443/wss${P}`)).toBe(true);
  });
});
