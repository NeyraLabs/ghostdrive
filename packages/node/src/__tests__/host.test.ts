import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode, publicOnly } from '../host.js';

const nodes: GhostNode[] = [];
afterAll(async () => { await Promise.all(nodes.map((n) => n.stop())); });

describe('the identity record reach hints', () => {
  it('names only addresses a stranger can use', () => {
    expect(publicOnly([
      '/ip4/127.0.0.2/tcp/4001/p2p/A', '/ip6/::1/tcp/4001/p2p/A', '/ip4/192.168.1.9/tcp/4001/p2p/A',
      '/ip4/203.0.113.7/tcp/4001/p2p/A', '/dns4/relay.example.com/tcp/443/wss/p2p/A',
    ])).toEqual(['/ip4/203.0.113.7/tcp/4001/p2p/A', '/dns4/relay.example.com/tcp/443/wss/p2p/A']);
  });

  it('does not hand a sender this node\'s loopback address under another spelling', async () => {
    const node = await GhostNode.create({
      listen: ['/ip4/127.0.0.2/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)),
      vaultRoot: new Uint8Array(randomBytes(32)), blocks: new MemoryBlockstore(),
    });
    nodes.push(node);
    expect(node.addresses.some((a) => a.includes('/127.0.0.2/'))).toBe(true);
    expect((await node.identityRecord()).reach ?? []).toEqual([]);
  }, 30_000);
});
