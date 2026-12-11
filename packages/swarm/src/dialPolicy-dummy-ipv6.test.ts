import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

describe('dummy-prefix IPv6 addresses in dial policy', () => {
  it('refuses 100:0:0:1::/64 over wss', () => {
    // 100:0:0:1::/64 is the dummy IPv6 prefix (RFC 9780): a placeholder source prefix that
    // is never a destination and is not forwarded, so no relay answers there and no
    // certificate covers it. It used to count as a public IPv6.
    for (const ip of ['100:0:0:1::1', '100:0:0:1:dead:beef::1', '0100:0000:0000:0001:ffff:ffff:ffff:ffff', '100::1:0:0:0:1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });

  it('still reaches neighbouring public IPv6', () => {
    for (const ip of ['100:0:0:2::1', '100:0:1:1::1', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
