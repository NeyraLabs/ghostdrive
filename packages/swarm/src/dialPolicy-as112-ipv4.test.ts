import { describe, expect, it } from 'vitest';
import { ip4Private, pageMayDial } from './dialPolicy.js';

describe('IPv4 AS112 anycast addresses in dial policy', () => {
  it('refuses AS112-v4 and direct-delegation AS112 over wss', () => {
    // 192.31.196.0/24 (AS112-v4) and 192.175.48.0/24 (direct delegation AS112) are shared
    // anycast DNS service addresses, not relay hosts; no certificate covers them, but they
    // used to count as public IPv4.
    for (const ip of ['192.31.196.1', '192.31.196.255', '192.175.48.1', '192.175.48.6']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });

  it('still reaches neighbouring public IPv4', () => {
    for (const ip of ['192.31.195.1', '192.31.197.1', '192.175.47.1', '192.175.49.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
