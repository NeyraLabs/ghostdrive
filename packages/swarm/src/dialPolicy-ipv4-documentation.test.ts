import { describe, expect, it } from 'vitest';
import { ip4Private, pageMayDial } from './dialPolicy.js';

describe('IPv4 documentation ranges in dial policy', () => {
  it('refuses TEST-NET-1/2/3 over wss', () => {
    for (const ip of ['192.0.2.1', '198.51.100.1', '203.0.113.9']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });
  it('still reaches neighbouring public IPv4', () => {
    for (const ip of ['192.0.1.1', '192.0.3.1', '198.51.99.1', '198.51.101.1', '203.0.112.1', '203.0.114.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
