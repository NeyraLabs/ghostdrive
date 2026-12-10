/**
 * Inbox limits: a stranger with fresh Ghost IDs
 * could fill the whole inbox, and a full inbox was answered "refused", which made real senders drop their mail.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryBlockstore, sealMessage, type Envelope } from '@ghostdrive/protocol';
import { GhostNode } from '../host.js';
import { Inbox } from '../mailbox.js';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const id = (): string => Array.from(randomBytes(26), (b) => B32[b % 32]).join('');
const env = (from: string, pad = 0): Envelope => ({ id: id(), from, to: 'x', ct: 'a'.repeat(pad) } as unknown as Envelope);

const dirs: string[] = [];
const cleanup: { stop(): Promise<void> }[] = [];
afterAll(async () => {
  await Promise.all(cleanup.map((c) => c.stop().catch(() => undefined)));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});
const tmp = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), 'gd-inbox-')); dirs.push(d); return d; };

describe('Inbox limits', () => {
  it('gives each sender a share, answers full (not a refusal), and frees the share on remove, across restarts', async () => {
    const dir = await tmp();
    const box = new Inbox(dir, { maxPerSender: 2, maxItems: 5 });
    expect(await box.put(env('stranger'))).toBe(true);
    expect(await box.put(env('Stranger'))).toBe(true); // Ghost IDs compare case-insensitively
    expect(await box.put(env('stranger'))).toBe('full');
    expect(await box.put(env('friend'))).toBe(true);
    const again = new Inbox(dir, { maxPerSender: 2, maxItems: 5 }); // counts rebuilt from disk
    expect(await again.put(env('stranger'))).toBe('full');
    const first = (await again.list()).find((i) => i.envelope.from.toLowerCase() === 'stranger')!;
    expect(await again.remove(first.id)).toBe(true);
    expect(await again.put(env('stranger'))).toBe(true);
    expect(await again.put(env('a'))).toBe(true);
    expect(await again.put(env('b'))).toBe(true); // the fifth
    expect(await again.put(env('c'))).toBe('full'); // the whole inbox (5)
  });

  it('keeps a byte budget, and storing the same envelope twice is not counted twice', async () => {
    const box = new Inbox(await tmp(), { maxBytes: 4_000 });
    const e = env('one', 1_500);
    expect(await box.put(e)).toBe(true);
    expect(await box.put(e)).toBe(true);
    expect(await box.put(env('two', 1_500))).toBe(true);
    expect(await box.put(env('three', 1_500))).toBe('full');
    expect(await box.put(env('three', 10))).toBe(true);
  });
});

describe('a full inbox between nodes', () => {
  it('keeps the message in the sender\'s outbox and delivers it once there is room', async () => {
    const mk = async (alias: string, inboxLimits?: { maxPerSender: number }): Promise<GhostNode> => {
      const n = await GhostNode.create({
        listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
        blocks: new MemoryBlockstore(), mailDir: await tmp(), alias, ...(inboxLimits ? { inboxLimits } : {}),
      });
      cleanup.push(n);
      return n;
    };
    const anna = await mk('anna', { maxPerSender: 1 });
    const dana = await mk('dana');
    await dana.dial(anna.addresses[0]!);
    const peer = anna.libp2p.peerId;
    const to = { ghostId: anna.identity.ghostId, boxKey: anna.mailbox.boxKey };
    const one = await sealMessage(dana.identity, dana.mailbox, to, { text: 'one', at: Date.now() });
    const two = await sealMessage(dana.identity, dana.mailbox, to, { text: 'two', at: Date.now() });
    expect((await dana.messenger.deliverTo(peer, one)).ok).toBe(true);
    const r = await dana.messenger.deliverTo(peer, two);
    expect(r).toMatchObject({ ok: false, reason: 'full' });
    expect(anna.messenger.stats.full).toBe(1);
    // the outbox keeps a 'full' message for a later try instead of dropping it like a refusal
    const sendTwo = dana.messenger.deliver.bind(dana.messenger);
    (dana.messenger as unknown as { deliver: (e: Envelope) => ReturnType<typeof sendTwo> }).deliver = (e) => dana.messenger.deliverTo(peer, e);
    await dana.outbox.enqueue(two);
    const until = Date.now() + 20_000;
    while (((await dana.outbox.list())[0]?.attempts ?? 0) < 1 && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
    const [waiting] = await dana.outbox.list();
    expect(waiting?.id).toBe(two.id);
    expect(waiting?.lastError).toMatch(/full/);
    const [got] = await anna.inbox.list();
    await anna.inbox.remove(got!.id);
    expect((await dana.messenger.deliverTo(peer, two)).ok).toBe(true);
  });
});

describe('a transient inbox failure between nodes', () => {
  it('is retryable, not a signed refusal, and the same envelope delivers once the inbox recovers', async () => {
    const mk = async (alias: string): Promise<GhostNode> => {
      const n = await GhostNode.create({
        listen: ['/ip4/127.0.0.1/tcp/0'], identitySeed: new Uint8Array(randomBytes(32)), vaultRoot: new Uint8Array(randomBytes(32)),
        blocks: new MemoryBlockstore(), mailDir: await tmp(), alias,
      });
      cleanup.push(n);
      return n;
    };
    const anna = await mk('anna');
    const dana = await mk('dana');
    await dana.dial(anna.addresses[0]!);
    const peer = anna.libp2p.peerId;
    const to = { ghostId: anna.identity.ghostId, boxKey: anna.mailbox.boxKey };
    const msg = await sealMessage(dana.identity, dana.mailbox, to, { text: 'retry me', at: Date.now() });
    const put = anna.inbox.put.bind(anna.inbox);
    anna.inbox.put = async () => { throw new Error('disk unavailable'); };
    const r = await dana.messenger.deliverTo(peer, msg);
    expect(r).toMatchObject({ ok: false, reason: 'unreachable' }); // the outbox keeps it, unlike a refusal
    expect(anna.messenger.stats.errors).toBe(1);
    expect(anna.messenger.stats.refused).toBe(0);
    anna.inbox.put = put;
    expect((await dana.messenger.deliverTo(peer, msg)).ok).toBe(true);
  });
});
