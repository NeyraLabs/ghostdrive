import { describe, expect, it } from 'vitest';
import { ip6Private, pageMayDial } from './dialPolicy.js';

const P = '/p2p/12D3KooWExample';

describe('the unassigned remainder of 2001::/23 in dial policy', () => {
  it('a page may not dial unassigned protocol-assignment addresses over wss', () => {
    // 2001::/23 is reserved for IETF protocol assignments (RFC 2928) and is not a valid,
    // globally reachable destination unless a more specific allocation allows it. Outside the
    // named allocations the block is unassigned (the former LISP EID space 2001:5::/32
    // included): no public relay answers there, but it used to count as public IPv6.
    for (const ip of ['2001:1::4', '2001:1:1::1', '2001:2:1::1', '2001:4::1', '2001:4:113::1', '2001:5::1', '2001:6::1', '2001:f::1', '2001:40::1', '2001:1ff::1', '2001:0040:0:0:0:0:0:1']) {
      expect(ip6Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(false);
    }
  });

  it('still reaches public IPv6 outside the block', () => {
    for (const ip of ['2001:200::1', '2001:4860:4860::8888', '2606:4700::1111']) {
      expect(ip6Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip6/${ip}/tcp/443/wss${P}`), ip).toBe(true);
    }
  });
});
