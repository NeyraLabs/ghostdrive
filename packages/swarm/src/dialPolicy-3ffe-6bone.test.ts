import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('what a page may dial (deprecated 6bone 3ffe::/16)', () => {
  it('refuses deprecated 6bone 3ffe::/16 addresses over wss', () => {
    for (const ip of ['3ffe::1', '3ffe:831f::1', '3ffe:ffff::1', '3ffe:0:0:0:0:0:0:1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches ordinary public IPv6 relays over wss', () => {
    for (const ip of ['2606:4700::1111', '2001:4860:4860::8888']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
  });
});
