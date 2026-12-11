import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox } from '../mailbox.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
afterEach(() => { vi.useRealTimers(); });

const mk = async (): Promise<{ box: Outbox; passes: () => number }> => {
  const dir = await mkdtemp(join(tmpdir(), 'gd-outbox-start-'));
  dirs.push(dir);
  const box = new Outbox(dir, { deliver: async () => ({ ok: true }) } as never);
  let passes = 0;
  box.holdWhile(async () => { passes += 1; return false; }); // counted once per pass
  return { box, passes: () => passes };
};

describe('Outbox start/stop', () => {
  it('a second start does not leave a timer running after stop', async () => {
    vi.useFakeTimers();
    const { box, passes } = await mk();
    box.start(1_000);
    box.start(1_000);
    await box.tick(); // let the first pass settle
    expect(passes()).toBe(1);
    box.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(passes()).toBe(1);
  });

  it('an unusable interval falls back to the default instead of hammering', async () => {
    vi.useFakeTimers();
    const { box, passes } = await mk();
    box.start(Number.NaN);
    await box.tick();
    expect(passes()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(passes()).toBe(1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(passes()).toBe(2);
    box.stop();
  });
});
