import { describe, expect, it } from 'vitest';
import { ip4Private, pageMayDial } from './dialPolicy.js';

describe('IPv4 AMT anycast addresses in dial policy', () => {
  it('refuses the AMT anycast prefix over wss', () => {
    // 192.52.193.0/24 is the AMT anycast relay-discovery prefix: a shared service address,
    // not a relay host a page dials over wss, and no certificate covers it. It used to count
    // as a public IPv4.
    for (const ip of ['192.52.193.1', '192.52.193.255']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });

  it('still reaches neighbouring public IPv4', () => {
    for (const ip of ['192.52.192.1', '192.52.194.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
