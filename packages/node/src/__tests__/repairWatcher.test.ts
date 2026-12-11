import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepairWatcher } from '../repair.js';

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
afterEach(() => { vi.useRealTimers(); });

const watcher = (dir: string, readContract: () => Promise<unknown>): RepairWatcher => new RepairWatcher({
  repoPath: dir,
  publicClient: { readContract } as never,
  walletClient: { account: { address: '0x00000000000000000000000000000000000000aa' } } as never,
  node: {} as never,
  network: {} as never,
  log: () => undefined,
});

describe('RepairWatcher lifecycle', () => {
  it('two refreshes at once run one pass at a time, so a ticket cannot get two keepers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gd-repair-watcher-'));
    dirs.push(dir);
    // A held ticket whose budget read is gated: each pass spends its time inside readContract.
    await writeFile(join(dir, 'repair-tickets.json'), JSON.stringify([
      { ticket: { body: { vault: '0x00000000000000000000000000000000000000bb', budgetId: 'ab'.repeat(32) } }, current: {} },
    ]));
    let inFlight = 0;
    let most = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const w = watcher(dir, async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await gate;
      inFlight -= 1;
      return [null, null, null, 0n, null, null, 0n, false];
    });
    const both = Promise.all([w.refresh(), w.refresh()]);
    await new Promise((r) => setTimeout(r, 50)); // let a second pass reach the budget read if it can
    release();
    await both;
    expect(most).toBe(1);
  });

  it('starting twice does not leave a timer running after stop', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'gd-repair-watcher-'));
    dirs.push(dir);
    const w = watcher(dir, async () => [null, null, null, 0n, null, null, 0n, false]);
    let passes = 0;
    w.refresh = async () => { passes += 1; };
    w.start();
    w.start();
    expect(passes).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(passes).toBe(2);
    w.stop();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(passes).toBe(2);
  });
});
