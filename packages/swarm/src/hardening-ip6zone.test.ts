import { describe, expect, it } from 'vitest';
import { hostKeyOf, isPrivateAddress, subnetOf } from './hardening.js';

describe('zoned IPv6 addresses in hardening', () => {
  it('judges /ip6zone/<iface>/ip6/<addr> by the address, not as an unknown public host', () => {
    // A link-local or unique-local peer reached over a named interface is still one of the user's own machines:
    // counting it as public put it under the per-host inbound rate limit the private ranges are exempt from.
    expect(isPrivateAddress('/ip6zone/eth0/ip6/fe80::1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6zone/eth0/ip6/fd00::1/tcp/4001')).toBe(true);
    expect(isPrivateAddress('/ip6zone/eth0/ip6/2606:4700:4700::1111/tcp/443')).toBe(false);
    // And a zoned public address still belongs to its subnet and /64, so it cannot escape the caps by
    // arriving with a zone (hostKeyOf used to return the whole multiaddr, port and all).
    expect(subnetOf('/ip6zone/eth0/ip6/2606:4700:4700::1111/tcp/443')).toBe(subnetOf('/ip6/2606:4700:4700::2222/tcp/443'));
    expect(hostKeyOf('/ip6zone/eth0/ip6/2606:4700:4700::1111/tcp/443')).toBe(hostKeyOf('/ip6/2606:4700:4700::2222/tcp/8443'));
  });
});
