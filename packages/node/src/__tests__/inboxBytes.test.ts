import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Envelope } from '@ghostdrive/protocol';
import { Inbox } from '../mailbox.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

describe('Inbox byte budget', () => {
  it('counts a damaged item\'s bytes on disk, so it cannot bypass the budget after a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-inbox-bytes-'));
    dirs.push(dir);
    const damaged = 'b'.repeat(26);
    await writeFile(join(dir, `${damaged}.json`), 'x'.repeat(4_000));
    const box = new Inbox(dir, { maxBytes: 4_000 });
    const env = { id: 'a'.repeat(26), from: 'friend', to: 'x', ct: 'hi' } as unknown as Envelope;
    expect(await box.put(env)).toBe('full');
    // removing the damaged item frees its bytes again
    expect(await box.remove(damaged)).toBe(true);
    expect(await box.put(env)).toBe(true);
  });
});
