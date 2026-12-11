import { describe, expect, it } from 'vitest';
import { ip4Private, pageMayDial } from './dialPolicy.js';

describe('IPv4 IETF protocol assignments in dial policy', () => {
  it('refuses 192.0.0.0/24 over wss', () => {
    for (const ip of ['192.0.0.1', '192.0.0.9', '192.0.0.10', '192.0.0.170', '192.0.0.255']) {
      expect(ip4Private(ip), ip).toBe(true);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(false);
    }
  });
  it('still reaches neighbouring public IPv4', () => {
    for (const ip of ['192.0.1.1', '192.1.0.1', '8.8.8.8']) {
      expect(ip4Private(ip), ip).toBe(false);
      expect(pageMayDial(`/ip4/${ip}/tcp/443/wss`), ip).toBe(true);
    }
  });
});
