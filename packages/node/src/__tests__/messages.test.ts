/**
 * Two people's nodes: Anna's node looks up Dana's identity through the DHT, Dana sends an envelope that lands in
 * Anna's inbox as ciphertext, a scheduled message waits in the outbox, and a message to someone offline keeps
 * retrying instead of being lost.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore, openMessage, sealMessage } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';

const cleanup: { stop(): Promise<void> }[] = [];
afterAll(async () => { await Promise.all(cleanup.map((c) => c.stop().catch(() => undefined))); });

async function node(alias: string): Promise<GhostNode> {
  const n = await GhostNode.create({
    listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
    blocks: new MemoryBlockstore(), mailDir: await mkdtemp(join(tmpdir(), 'gd-mail-')), alias,
  });
  cleanup.push(n);
  return n;
}

async function waitFor(cond: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe('messages between nodes', () => {
  it('looks up an identity, delivers an envelope, keeps it as ciphertext, and the owner opens it', async () => {
    const dana = await node('dana');
    const anna = await node('anna');
    await anna.dial(dana.addresses[0]!);
    await dana.messenger.announce();
    await anna.messenger.announce();

    // Who is Dana? Anna's node asks the swarm.
    let rec = await anna.messenger.lookup(dana.identity.ghostId);
    if (!rec) { await waitFor(async () => (rec = await anna.messenger.lookup(dana.identity.ghostId)) !== null); }
    expect(rec!.alias).toBe('dana');
    expect(rec!.boxKey).toBe(dana.mailbox.boxKey);

    // Dana writes to Anna.
    const annaRec = (await dana.messenger.lookup(anna.identity.ghostId))!;
    const env = await sealMessage(dana.identity, dana.mailbox, { ghostId: anna.identity.ghostId, boxKey: annaRec.boxKey }, { text: 'coffee at 9?', at: Date.now(), alias: 'dana' });
    const sent = await dana.outbox.enqueue(env);
    expect(sent.state).toBe('pending');
    await waitFor(async () => (await anna.inbox.list()).length === 1);
    const [item] = await anna.inbox.list();
    expect(JSON.stringify(item)).not.toContain('coffee');
    const opened = await openMessage(item!.envelope, { ghostId: anna.identity.ghostId, mailbox: anna.mailbox });
    expect(opened.body.text).toBe('coffee at 9?');
    expect(opened.body.alias).toBe('dana');
    expect(await dana.outbox.list()).toHaveLength(0);
    expect(await anna.inbox.remove(item!.id)).toBe(true);
    expect(await anna.inbox.list()).toHaveLength(0);

    // Scheduled: stays in the outbox until its time.
    const later = await sealMessage(dana.identity, dana.mailbox, { ghostId: anna.identity.ghostId, boxKey: annaRec.boxKey }, { text: 'reminder', at: Date.now() });
    const scheduled = await dana.outbox.enqueue(later, Date.now() + 3600_000);
    expect(scheduled.state).toBe('scheduled');
    expect((await dana.outbox.list())[0]?.state).toBe('scheduled');
    await dana.outbox.tick();
    expect(await anna.inbox.list()).toHaveLength(0);
    expect(await dana.outbox.cancel(later.id)).toBe(true);

    // Offline addressee: the envelope waits with a retry time instead of being dropped.
    const ghost = await node('ghost');
    const ghostRec = (await ghost.identityRecord());
    await ghost.stop();
    const toGhost = await sealMessage(dana.identity, dana.mailbox, { ghostId: ghost.identity.ghostId, boxKey: ghostRec.boxKey }, { text: 'are you there?', at: Date.now() });
    await dana.outbox.enqueue(toGhost);
    await waitFor(async () => ((await dana.outbox.list())[0]?.attempts ?? 0) >= 1);
    const [waiting] = await dana.outbox.list();
    expect(waiting?.nextTry).toBeGreaterThan(Date.now());
    expect(waiting?.lastError).toBeDefined();
  }, 60_000);
});
