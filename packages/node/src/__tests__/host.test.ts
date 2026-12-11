import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function spawnCounting(): Promise<{ node: GhostNode; count: () => number }> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'],
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(),
  });
  let n = 0;
  (node.network as { reprovideAll: () => Promise<void> }).reprovideAll = async () => { n += 1; };
  return { node, count: () => n };
}

describe('GhostNode.startReprovide', () => {
  it('an unusable interval falls back to the default instead of reproviding every millisecond', async () => {
    const { node, count } = await spawnCounting();
    try {
      node.startReprovide(Number.NaN);
      await wait(50);
      expect(count()).toBe(1); // the immediate pass only; the default 12 h interval has not ticked
    } finally {
      await node.stop();
    }
  });

  it('starting again replaces the timer, so stop() leaves nothing running', async () => {
    const { node, count } = await spawnCounting();
    node.startReprovide(10);
    node.startReprovide(10);
    await wait(35);
    await node.stop();
    const atStop = count();
    await wait(50);
    expect(count()).toBe(atStop);
  });
});
