import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Envelope } from '@ghostdrive/protocol';
import { Outbox } from '../mailbox.js';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

// the outbox went on delivering what agents had queued after outgoing actions were paused
describe('the outbox while outgoing actions are paused', () => {
  it('holds what an agent queued until Resume, and still sends the person\'s own messages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-outbox-'));
    dirs.push(dir);
    const sent: string[] = [];
    const outbox = new Outbox(dir, { deliver: async (e: Envelope) => { sent.push(e.id); return { ok: true }; } } as unknown as ConstructorParameters<typeof Outbox>[1]);
    let stopped = true;
    outbox.holdWhile(async () => stopped);
    const env = (id: string) => ({ id } as unknown as Envelope);
    await outbox.enqueue(env('a'.repeat(32)), Date.now(), { byAgent: true });
    await outbox.enqueue(env('b'.repeat(32)));
    await outbox.tick();
    await outbox.tick();
    expect(sent).toEqual(['b'.repeat(32)]);
    expect((await outbox.list()).map((i) => i.id)).toEqual(['a'.repeat(32)]);
    stopped = false;
    await outbox.tick();
    expect(sent).toEqual(['b'.repeat(32), 'a'.repeat(32)]);
    expect(await outbox.list()).toEqual([]);
  });
});

// a message scheduled more than a week ahead was deleted at its due time without a first delivery attempt:
// the week of trying runs from when it is due, not from when it was queued
describe('the outbox retry week', () => {
  it('tries a long-scheduled message when it comes due, and still drops one due over a week ago', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-outbox-'));
    dirs.push(dir);
    const sent: string[] = [];
    const outbox = new Outbox(dir, { deliver: async (e: Envelope) => { sent.push(e.id); return { ok: true }; } } as unknown as ConstructorParameters<typeof Outbox>[1]);
    const now = Date.now();
    const day = 24 * 3600_000;
    const queued = async (id: string, createdAt: number, at: number): Promise<void> => {
      await writeFile(join(dir, `${id}.json`), JSON.stringify({ envelope: { id }, createdAt, at, attempts: 0, nextTry: at }));
    };
    await queued('c'.repeat(32), now - 8 * day, now - 3600_000);
    await queued('d'.repeat(32), now - 8 * day, now - 8 * day);
    await outbox.tick();
    expect(sent).toEqual(['c'.repeat(32)]);
    expect(await outbox.list()).toEqual([]);
  });
});
