import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { registerHostStart } from '../extensions.js';

// A host start hook that fails the first create it sees, after an earlier hook has already started
// something: the failed create must stop that hook's work and the libp2p under it, not leak both.
let failNextCreate = false;
let hookStops = 0;
registerHostStart({
  name: 'host-create-cleanup-test-started',
  run: async () => {
    if (!failNextCreate) return undefined;
    return () => { hookStops += 1; };
  },
});
registerHostStart({
  name: 'host-create-cleanup-test-failing',
  run: async () => {
    if (!failNextCreate) return undefined;
    failNextCreate = false;
    throw new Error('host start hook failed');
  },
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

describe('GhostNode.create failing part-way', () => {
  it('stops what already started and frees the listen port for a retry', async () => {
    const port = await freePort();
    const opts = () => ({
      listen: [`/ip4/127.0.0.1/tcp/${port}`],
      identitySeed: new Uint8Array(randomBytes(32)),
      vaultRoot: new Uint8Array(randomBytes(32)),
      blocks: new MemoryBlockstore(),
    });
    failNextCreate = true;
    await expect(GhostNode.create(opts())).rejects.toThrow('host start hook failed');
    expect(hookStops).toBe(1);
    // The leaked libp2p would still hold this port; a retry on it must be able to listen.
    const node = await GhostNode.create(opts());
    await node.stop();
  }, 30_000);
});
