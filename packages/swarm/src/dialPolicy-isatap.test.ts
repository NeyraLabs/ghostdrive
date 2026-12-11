import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('ISATAP addresses in dial policy', () => {
  it('judges an ISATAP identifier by the IPv4 it embeds, under a global prefix too', () => {
    // The ISATAP interface identifier is ::0:5efe:<IPv4>: 2606:4700::5efe:a00:1 embeds
    // 10.0.0.1 under a global prefix. It used to count as a public IPv6, so a page could
    // dial LAN, loopback and CGNAT addresses over wss through that spelling.
    for (const ip of ['2606:4700::5efe:a00:1', '2606:4700::5efe:10.0.0.1', '2606:4700:0:0:0:5efe:7f00:1', '2606:4700::5efe:6440:a']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches a public embedded address and a public IPv6', () => {
    for (const ip of ['2606:4700::5efe:808:808', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
  });
});
