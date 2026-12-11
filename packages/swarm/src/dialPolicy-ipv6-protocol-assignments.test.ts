import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

describe('IPv6 IETF protocol assignments in dial policy', () => {
  it('refuses anycast, AMT, AS112 and drone-ID addresses over wss', () => {
    for (const ip of ['2001:1::1', '2001:1::2', '2001:1::3', '2001:3::1', '2001:4:112::1', '2620:4f:8000::1', '2001:30::1', '2001:3f::1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });
  it('still reaches neighbouring public IPv6', () => {
    for (const ip of ['2001:1::4', '2001:1::10', '2001:4:113::1', '2620:4f:8001::1', '2001:40::1', '2001:300::1', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
