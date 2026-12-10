import { describe, expect, it, vi } from 'vitest';
import { KEEP_ALIVE } from '@libp2p/interface';
import { multiaddr } from '@multiformats/multiaddr';
import { DEFAULT_MAX_PER_SUBNET, InboundRateLimiter, NODE_CONNECTION_LIMITS, SubnetLimiter, combineGaters, hostKeyOf, isPrivateAddress, keepAlive, redialBootstrap, subnetOf } from '@ghostdrive/swarm';
import { peerIdFromString } from '@libp2p/peer-id';

const conns = (addrs: string[]) => ({ getConnections: () => addrs.map((a) => ({ remoteAddr: multiaddr(a) })) }) as never;

describe('subnetOf', () => {
  it('groups IPv4 by /24 and IPv6 by /48, ignoring ports and peer ids', () => {
    expect(subnetOf('/ip4/203.0.113.7/tcp/4001')).toBe('4:203.0.113');
    expect(subnetOf('/ip4/203.0.113.250/tcp/9/ws/p2p/12D3KooWExample')).toBe('4:203.0.113');
    expect(subnetOf('/ip4/203.0.114.7/tcp/4001')).toBe('4:203.0.114');
    expect(subnetOf('/ip6/2001:db8:abcd:12::1/tcp/4001')).toBe('6:2001:db8:abcd');
    expect(subnetOf('/ip6/2001:db8:abcd:ffff:1:2:3:4/tcp/1')).toBe('6:2001:db8:abcd');
    expect(subnetOf('/ip6/::1/tcp/1')).toBe('6:0:0:0');
  });

  it('counts an IPv4-mapped IPv6 address as its IPv4 address, either spelling', () => {
    expect(subnetOf('/ip6/::ffff:203.0.113.9/tcp/1')).toBe('4:203.0.113');
    expect(subnetOf('/ip6/::ffff:cb00:7109/tcp/1')).toBe('4:203.0.113');
    expect(hostKeyOf('/ip6/::ffff:203.0.113.9/tcp/1')).toBe('4:203.0.113.9');
    expect(hostKeyOf('/ip6/::ffff:cb00:7109/tcp/1')).toBe('4:203.0.113.9');
    expect(isPrivateAddress('/ip6/::ffff:127.0.0.1/tcp/1')).toBe(true);
    expect(isPrivateAddress('/ip6/::ffff:7f00:1/tcp/1')).toBe(true);
    expect(isPrivateAddress('/ip6/::ffff:203.0.113.9/tcp/1')).toBe(false);
  });

  it('has no subnet for relayed and DNS addresses', () => {
    expect(subnetOf('/ip4/203.0.113.7/tcp/4001/p2p/12D3KooWRelay/p2p-circuit/p2p/12D3KooWTarget')).toBeNull();
    expect(subnetOf('/dns4/node.ghostdrive.com/tcp/443/wss')).toBeNull();
  });
});

describe('isPrivateAddress', () => {
  it('recognises loopback, RFC 1918, link-local, CGNAT and IPv6 ULA / link-local', () => {
    for (const a of ['/ip4/127.0.0.1/tcp/1', '/ip4/10.1.2.3/tcp/1', '/ip4/172.20.0.1/tcp/1', '/ip4/192.168.1.5/tcp/1',
      '/ip4/169.254.0.9/tcp/1', '/ip4/100.64.0.1/tcp/1', '/ip6/::1/tcp/1', '/ip6/fd12:3456::1/tcp/1', '/ip6/fe80::1/tcp/1']) {
      expect(isPrivateAddress(a), a).toBe(true);
    }
    for (const a of ['/ip4/8.8.8.8/tcp/1', '/ip4/172.32.0.1/tcp/1', '/ip4/100.128.0.1/tcp/1', '/ip6/2001:db8::1/tcp/1']) {
      expect(isPrivateAddress(a), a).toBe(false);
    }
  });
});

describe('SubnetLimiter', () => {
  it('refuses a public subnet once it holds maxPerSubnet connections, and only that subnet', () => {
    const limiter = new SubnetLimiter({ maxPerSubnet: 3 });
    limiter.attach(conns(['/ip4/198.51.100.1/tcp/1', '/ip4/198.51.100.2/tcp/1', '/ip4/198.51.100.3/tcp/1', '/ip4/192.0.2.1/tcp/1']));
    expect(limiter.deny('/ip4/198.51.100.99/tcp/5')).toBe(true);
    expect(limiter.deny('/ip4/192.0.2.2/tcp/5')).toBe(false);
    expect(limiter.deny('/ip4/203.0.113.1/tcp/5')).toBe(false);
    expect(limiter.refused).toBe(1);
  });

  it('exempts private and loopback ranges unless asked, and never limits before a node is attached', () => {
    const many = Array.from({ length: 20 }, (_, i) => `/ip4/127.0.0.${i + 1}/tcp/1`);
    const exempt = new SubnetLimiter({ maxPerSubnet: 2 });
    expect(exempt.deny('/ip4/127.0.0.50/tcp/1')).toBe(false); // not attached yet
    exempt.attach(conns(many));
    expect(exempt.deny('/ip4/127.0.0.50/tcp/1')).toBe(false);
    const strict = new SubnetLimiter({ maxPerSubnet: 2, limitPrivate: true });
    strict.attach(conns(many));
    expect(strict.deny('/ip4/127.0.0.50/tcp/1')).toBe(true);
  });

  it('defaults to 8 per subnet and plugs into libp2p as an inbound gater', async () => {
    const limiter = new SubnetLimiter();
    expect(limiter.maxPerSubnet).toBe(DEFAULT_MAX_PER_SUBNET);
    limiter.attach(conns(Array.from({ length: 8 }, (_, i) => `/ip4/198.51.100.${i + 1}/tcp/1`)));
    const gate = limiter.gater().denyInboundConnection!;
    expect(await gate({ remoteAddr: multiaddr('/ip4/198.51.100.200/tcp/1') } as never)).toBe(true);
  });
});

describe('keepAlive', () => {
  it('tags bootstrap peers keep-alive and skips addresses without a peer id', async () => {
    const merged: { id: string; tags: Record<string, unknown> }[] = [];
    const node = { peerStore: { merge: async (id: { toString(): string }, data: { tags: Record<string, unknown> }) => { merged.push({ id: id.toString(), tags: data.tags }); } } };
    const id = '12D3KooWDwukbWZ2PSu3K5McJbTqEcCXN5vBhHUgfsuKiJJQ7rd9';
    const n = await keepAlive(node as never, [`/ip4/203.0.113.5/tcp/4001/p2p/${id}`, '/ip4/203.0.113.6/tcp/4001']);
    expect(n).toBe(1);
    expect(merged).toEqual([{ id, tags: { [KEEP_ALIVE]: { value: 1 } } }]);
  });
});

describe('inbound rate limit', () => {
  const conn = (addr: string) => ({ remoteAddr: multiaddr(addr) }) as never;
  const peerA = peerIdFromString('12D3KooWRBGumkWJ6AkHZKQ2RpNob6uakHfR9r5eP4PTBuwadUgN');
  const peerB = peerIdFromString('12D3KooWDopL1VjPhFqwexmaHNhseEWK4DGk6tw61KLVkBKQti3g');

  it('limits a public IP, not loopback or a tunnel\'s local hop', async () => {
    let t = 0;
    const g = new InboundRateLimiter(5, () => t).gater();
    for (let i = 0; i < 5; i++) expect(await g.denyInboundConnection!(conn('/ip4/203.0.113.9/tcp/4001'))).toBe(false);
    expect(await g.denyInboundConnection!(conn('/ip4/203.0.113.9/tcp/4001'))).toBe(true);
    expect(await g.denyInboundConnection!(conn('/ip4/198.51.100.2/tcp/4001'))).toBe(false); // another host
    for (let i = 0; i < 50; i++) expect(await g.denyInboundConnection!(conn('/ip4/127.0.0.1/tcp/4370/ws'))).toBe(false);
    t = 1000;
    expect(await g.denyInboundConnection!(conn('/ip4/203.0.113.9/tcp/4001'))).toBe(false);
  });

  it('counts an IPv6 host by its /64, so rotating addresses inside one line does not reset the limit', async () => {
    expect(hostKeyOf('/ip6/2001:db8:1:2:aaaa::1/tcp/1')).toBe('6:2001:db8:1:2::/64');
    expect(hostKeyOf('/ip6/2001:db8:1:2:ffff:1:2:3/tcp/1')).toBe('6:2001:db8:1:2::/64');
    expect(hostKeyOf('/ip4/203.0.113.9/tcp/1/ws')).toBe('4:203.0.113.9');
    const g = new InboundRateLimiter(5, () => 0).gater();
    for (let i = 0; i < 5; i++) expect(await g.denyInboundConnection!(conn(`/ip6/2001:db8:1:2::${i + 1}/tcp/4001`))).toBe(false);
    expect(await g.denyInboundConnection!(conn('/ip6/2001:db8:1:2::99/tcp/4001'))).toBe(true);
    expect(await g.denyInboundConnection!(conn('/ip6/2001:db8:1:3::1/tcp/4001'))).toBe(false); // the next /64
  });

  it('counts a relayed circuit against the peer behind it, not the relay', async () => {
    const g = new InboundRateLimiter(5, () => 0).gater();
    const circuit = conn(`/ip4/203.0.113.9/tcp/443/ws/p2p/${peerB}/p2p-circuit`);
    for (let i = 0; i < 20; i++) expect(await g.denyInboundConnection!(circuit)).toBe(false);
    for (let i = 0; i < 5; i++) expect(await g.denyInboundRelayedConnection!(peerB, peerA)).toBe(false);
    expect(await g.denyInboundRelayedConnection!(peerB, peerA)).toBe(true);
    expect(await g.denyInboundRelayedConnection!(peerB, peerB)).toBe(false);
  });

  it('combines gaters: denied when any one denies', async () => {
    const g = combineGaters({ denyInboundConnection: () => false }, { denyInboundConnection: () => true }, { denyDialPeer: () => false });
    expect(await g.denyInboundConnection!(conn('/ip4/203.0.113.9/tcp/1'))).toBe(true);
    expect(await g.denyDialPeer!(peerA)).toBe(false);
  });
});

// After a relay restart libp2p's five keep-alive redials ran out and storage nodes stayed off the relay until they were
// restarted. redialBootstrap dials a bootstrap peer again while there is no connection to it.
describe('redialBootstrap', () => {
  it('dials a bootstrap peer again only while it is not connected, and stops', async () => {
    vi.useFakeTimers();
    try {
      const relay = '/dns4/relay.example/tcp/443/tls/ws/p2p/12D3KooWRBGumkWJ6AkHZKQ2RpNob6uakHfR9r5eP4PTBuwadUgN';
      let connected = false;
      const dials: string[] = [];
      const fake = { getConnections: () => (connected ? [{}] : []), dial: async (a: { toString(): string }) => { dials.push(a.toString()); return {}; } };
      const stop = redialBootstrap(fake, [relay, '/ip4/1.2.3.4/tcp/1', 'not an address'], 60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toEqual([relay]);
      connected = true;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(dials).toHaveLength(1);
      connected = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toHaveLength(2);
      stop();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(dials).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('asks libp2p for patient keep-alive redials', () => {
    expect(NODE_CONNECTION_LIMITS.reconnectRetries).toBeGreaterThanOrEqual(10);
    expect(NODE_CONNECTION_LIMITS.reconnectRetryInterval).toBeGreaterThanOrEqual(2_000);
  });
});
