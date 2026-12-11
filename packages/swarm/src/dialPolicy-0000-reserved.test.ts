import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('what a page may dial (reserved 0000::/8)', () => {
  it('refuses reserved 0000::/8 addresses over wss', () => {
    for (const ip of ['1::1', 'ab::1', 'ff::1', '0:1::1', '00ab:0:0:0:0:0:0:1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still judges the embedded-IPv4 prefixes by the IPv4 they embed', () => {
    for (const ip of ['::808:808', '::ffff:808:808', '::ffff:0:808:808', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
    for (const ip of ['::a00:1', '::ffff:a00:1', '::ffff:0:a00:1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });
});
