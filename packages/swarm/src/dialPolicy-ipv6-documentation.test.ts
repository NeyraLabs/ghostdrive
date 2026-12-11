import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

describe('IPv6 documentation ranges in dial policy', () => {
  it('refuses 2001:db8::/32 and 3fff::/20 over wss', () => {
    for (const ip of ['2001:db8::1', '2001:0db8:ffff::1', '3fff::1', '3fff:fff::1', '3fff:0abc::1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });
  it('still reaches neighbouring public IPv6', () => {
    for (const ip of ['2001:db9::1', '3fff:1000::1', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
