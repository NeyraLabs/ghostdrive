import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('what a page may dial (reserved c000::/3)', () => {
  it('refuses reserved c000::/3 addresses over wss', () => {
    for (const ip of ['c000::1', 'cabc::1', 'dfff::1', 'c000:0:0:0:0:0:0:1']) {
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
