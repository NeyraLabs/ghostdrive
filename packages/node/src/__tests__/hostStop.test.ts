import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { registerHostStart } from '../extensions.js';

let counting = false;
let hookStops = 0;
registerHostStart({
  name: 'host-stop-test-counting',
  run: async () => (counting ? () => { hookStops += 1; } : undefined),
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

describe('GhostNode.stop', () => {
  it('a step that throws does not leave libp2p listening, and stopping twice stops once', async () => {
    const port = await freePort();
    const opts = () => ({
      listen: [`/ip4/127.0.0.1/tcp/${port}`],
      identitySeed: new Uint8Array(randomBytes(32)),
      vaultRoot: new Uint8Array(randomBytes(32)),
      blocks: new MemoryBlockstore(),
    });
    counting = true;
    const node = await GhostNode.create(opts());
    counting = false;
    // The synchronous stops used to run unguarded, ahead of libp2p.stop().
    (node as unknown as { stopReservationRelease: () => void }).stopReservationRelease = () => { throw new Error('release stop failed'); };
    (node.outbox as { stop: () => void }).stop = () => { throw new Error('outbox stop failed'); };
    await node.stop();
    await node.stop();
    expect(hookStops).toBe(1);
    // libp2p really stopped despite the throwing steps: the port can be listened on again.
    const again = await GhostNode.create(opts());
    await again.stop();
  }, 30_000);
});
