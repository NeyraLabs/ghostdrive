import { describe, expect, it } from 'vitest';
import { ip4Private, pageMayDial } from './dialPolicy.js';

describe('deprecated 6to4 relay anycast addresses in dial policy', () => {
  it('refuses 192.88.99.0/24 over wss', () => {
    // 192.88.99.0/24 was the 6to4 relay anycast prefix (deprecated; .2 is the 6a44 relay
    // anycast address): not a relay host a page dials over wss, and no certificate covers it.
    // It used to count as a public IPv4.
    for (const ip of ['192.88.99.1', '192.88.99.2', '192.88.99.255']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });

  it('still reaches neighbouring public IPv4', () => {
    for (const ip of ['192.88.98.1', '192.88.100.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
