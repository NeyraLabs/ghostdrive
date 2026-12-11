import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Envelope } from '@ghostdrive/protocol';
import { Outbox } from '../mailbox.js';

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

// enqueue promises delivery is attempted at once when due, but a tick during a running pass only shared
// that pass — whose snapshot predates the new message — so a message sent while another delivery was
// still in flight waited for the next interval, and the tick the API awaited had no result for it
describe('queueing an outbox message while a pass is running', () => {
  it('attempts the new message in the same tick instead of waiting for the next interval', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-outbox-'));
    dirs.push(dir);
    const a = 'a'.repeat(32);
    const b = 'b'.repeat(32);
    const now = Date.now();
    await writeFile(join(dir, `${a}.json`), JSON.stringify({ envelope: { id: a }, createdAt: now, at: now, attempts: 0, nextTry: now }));
    const sent: string[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const outbox = new Outbox(dir, {
      deliver: async (e: Envelope) => { sent.push(e.id); if (e.id === a) await gate; return { ok: true, peer: 'p' }; },
    } as unknown as ConstructorParameters<typeof Outbox>[1]);
    const ticking = outbox.tick();
    while (sent.length === 0) await new Promise((r) => setTimeout(r, 5));
    await outbox.enqueue({ id: b } as unknown as Envelope);
    const ticking2 = outbox.tick();
    release();
    const results = await ticking2;
    await ticking;
    expect(sent).toEqual([a, b]);
    expect(results[b]?.ok).toBe(true);
    expect(await outbox.list()).toEqual([]);
  });
});
