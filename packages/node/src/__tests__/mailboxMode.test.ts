import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Envelope } from '@ghostdrive/protocol';
import { Inbox, Outbox } from '../mailbox.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
const tmp = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), 'gd-mailbox-mode-')); dirs.push(d); return d; };
const env = (id: string): Envelope => ({ id, from: 'alice', to: 'bob', ct: 'x' } as unknown as Envelope);
const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe('mailbox items on disk', () => {
  it('are owner-only, like the rest of the repo, whatever the umask', async () => {
    const root = await tmp();
    const inboxDir = join(root, 'inbox');
    const outboxDir = join(root, 'outbox');
    expect(await new Inbox(inboxDir).put(env('a'.repeat(26)))).toBe(true);
    const outbox = new Outbox(outboxDir, { deliver: async () => ({ ok: true }) } as never);
    await outbox.enqueue(env('b'.repeat(26)), Date.now() + 3_600_000);
    expect(await modeOf(inboxDir)).toBe(0o700);
    expect(await modeOf(outboxDir)).toBe(0o700);
    for (const dir of [inboxDir, outboxDir]) {
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      expect(await modeOf(join(dir, files[0]!))).toBe(0o600);
    }
  });
});
