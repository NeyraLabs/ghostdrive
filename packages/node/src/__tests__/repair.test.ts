/**
 * Regression: a peer that opens repair-ticket streams and sends nothing must not hold them for good.
 * serveRepairTickets takes only 4 inbound streams, so four silent ones would stop every owner's
 * ticket from ever arriving.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { REPAIR_TICKET_PROTOCOL, serveRepairTickets } from '../repair.js';

const nodes: GhostNode[] = [];
const dirs: string[] = [];

async function spawn(): Promise<GhostNode> {
  const node = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'],
    identitySeed: new Uint8Array(randomBytes(32)),
    vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(),
    provide: false,
  });
  nodes.push(node);
  return node;
}

afterAll(async () => {
  await Promise.all(nodes.map((n) => n.stop()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe('serveRepairTickets', () => {
  it('closes a stream that sends no ticket instead of holding it open', async () => {
    const delegate = await spawn();
    const silent = await spawn();
    const dir = await mkdtemp(join(tmpdir(), 'gd-repair-'));
    dirs.push(dir);
    await serveRepairTickets(delegate.libp2p, dir, '0x' + 'a'.repeat(40), undefined, 300);
    await silent.dial(delegate.addresses[0] as string);
    const stream = await silent.libp2p.dialProtocol(delegate.libp2p.peerId, REPAIR_TICKET_PROTOCOL);
    // send nothing: the delegate must end the stream on its own, well inside the wait below
    const ended = (async () => {
      try {
        for await (const chunk of stream.source) void chunk; // a refusal frame is fine too
      } catch { /* a reset is also the delegate ending it */ }
      return 'ended';
    })();
    const stillOpen = new Promise<string>((r) => setTimeout(() => r('still open'), 10_000));
    expect(await Promise.race([ended, stillOpen])).toBe('ended');
  }, 30_000);
});
