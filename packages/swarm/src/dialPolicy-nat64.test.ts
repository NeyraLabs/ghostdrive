import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('NAT64 addresses in dial policy', () => {
  it('judges the well-known prefix by the IPv4 it embeds', () => {
    // 64:ff9b::/96 translates to the IPv4 in its last 32 bits: 64:ff9b::a00:1 is 10.0.0.1.
    // It used to count as a public IPv6, so a page could dial LAN and loopback addresses
    // over wss through a NAT64 gateway by spelling them under the translation prefix.
    for (const ip of [
      '64:ff9b::a00:1',
      '64:ff9b::7f00:1',
      '64:ff9b::10.0.0.1',
      '0064:ff9b:0000:0000:0000:0000:c0a8:0101',
      '64:ff9b::6440:a',
    ]) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('treats the local-use NAT64 prefix as local, and a public embedded address as public', () => {
    expect(ip6Private('64:ff9b:1::a00:1')).toBe(true);
    expect(pageMayDial(`/ip6/64:ff9b:1::a00:1/tcp/443/wss${P}`)).toBe(false);
    expect(ip6Private('64:ff9b::808:808')).toBe(false);
    expect(pageMayDial(`/ip6/64:ff9b::808:808/tcp/443/wss${P}`)).toBe(true);
    expect(ip6Private('2606:4700::1111')).toBe(false);
  });
});
