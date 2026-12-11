import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Envelope } from '@ghostdrive/protocol';
import { Outbox } from '../mailbox.js';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function queued(dir: string, id: string): Promise<void> {
  const now = Date.now();
  await writeFile(join(dir, `${id}.json`), JSON.stringify({ envelope: { id }, createdAt: now, at: now, attempts: 0, nextTry: now }));
}

// a pass works from a snapshot of the outbox directory, and one delivery can take minutes (provider lookup
// plus a stream per provider): cancelling a queued message during that window answered true, and the pass
// still delivered it when its turn came
describe('cancelling an outbox message while a pass is running', () => {
  it('does not deliver a message cancelled before its turn, and a failed in-flight delivery does not resurrect a cancelled one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-outbox-'));
    dirs.push(dir);
    const a = 'a'.repeat(32);
    const b = 'b'.repeat(32);
    await queued(dir, a);
    await queued(dir, b);
    const sent: string[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const outbox = new Outbox(dir, {
      deliver: async (e: Envelope) => { sent.push(e.id); if (sent.length === 1) await gate; return { ok: true, peer: 'p' }; },
    } as unknown as ConstructorParameters<typeof Outbox>[1]);
    const ticking = outbox.tick();
    while (sent.length === 0) await new Promise((r) => setTimeout(r, 5));
    const cancelled = sent[0] === a ? b : a;
    expect(await outbox.cancel(cancelled)).toBe(true);
    release();
    await ticking;
    expect(sent).not.toContain(cancelled);
    expect(await outbox.list()).toEqual([]);

    // the same snapshot, the other way round: cancelled while its own delivery is in flight, and that
    // delivery then fails — the retry write must not bring the cancelled message back
    await queued(dir, a);
    let release2 = (): void => undefined;
    const gate2 = new Promise<void>((r) => { release2 = r; });
    const failing = new Outbox(dir, {
      deliver: async () => { await gate2; return { ok: false, reason: 'unreachable', detail: 'offline' }; },
    } as unknown as ConstructorParameters<typeof Outbox>[1]);
    const ticking2 = failing.tick();
    await new Promise((r) => setTimeout(r, 25));
    expect(await failing.cancel(a)).toBe(true);
    release2();
    await ticking2;
    expect(await failing.list()).toEqual([]);
  });
});
