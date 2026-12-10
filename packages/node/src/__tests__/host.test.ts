import { describe, expect, it } from 'vitest';
import { isPrivateAddress, publicOnly } from '../host.js';

describe('isPrivateAddress (host)', () => {
  it('counts an IPv4-mapped IPv6 address as its IPv4 address, either spelling', () => {
    for (const a of [
      '/ip6/::ffff:127.0.0.1/tcp/4001',
      '/ip6/::ffff:7f00:1/tcp/4001',
      '/ip6/0:0:0:0:0:ffff:c0a8:101/tcp/4001',
      '/ip6/::ffff:10.0.0.1/tcp/4001',
      '/ip6/::ffff:0.0.0.0/tcp/4001',
    ]) expect(isPrivateAddress(a), a).toBe(true);
    for (const a of ['/ip6/::ffff:8.8.8.8/tcp/4001', '/ip6/::ffff:808:808/tcp/4001']) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });

  it('knows loopback and unspecified in expanded spelling too', () => {
    expect(isPrivateAddress('/ip6/0:0:0:0:0:0:0:1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6/0::1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6/::/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6/fd00::1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6/fe80::1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6/2606:4700::1111/tcp/4001')).toBe(false);
    expect(isPrivateAddress('/dns4/relay.example.com/tcp/443/wss')).toBe(false);
  });

  it('publicOnly drops a mapped loopback from what a public relay announces', () => {
    const addrs = ['/ip6/::ffff:127.0.0.1/tcp/4001', '/ip4/203.0.113.7/tcp/4001', '/dns4/relay.example.com/tcp/443/wss'];
    expect(publicOnly(addrs)).toEqual(['/ip4/203.0.113.7/tcp/4001', '/dns4/relay.example.com/tcp/443/wss']);
  });
});
