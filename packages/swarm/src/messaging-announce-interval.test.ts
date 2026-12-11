import { describe, expect, it, vi } from 'vitest';
import { Messenger } from './messaging.js';

async function startWith(announceEveryMs: number): Promise<void> {
  const node = {
    handle: async () => undefined,
    unhandle: async () => undefined,
    contentRouting: { provide: async () => undefined },
  };
  const m = new Messenger(node as never, {
    ghostId: 'someone',
    identityRecord: async () => { throw new Error('not used'); },
    onMessage: async () => true,
    announceEveryMs,
  });
  await m.start();
  await m.stop();
}

describe('Messenger announce interval', () => {
  it('falls back to ten minutes for an unusable interval instead of announcing every millisecond', async () => {
    const delays: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((_fn: unknown, ms?: number) => {
      delays.push(ms);
      return { unref: () => undefined };
    }) as never);
    try {
      for (const every of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) await startWith(every);
      expect(delays).toEqual([600_000, 600_000, 600_000, 600_000]);
    } finally { spy.mockRestore(); }
  });

  it('keeps a usable interval and clamps one past the timer limit', async () => {
    const delays: unknown[] = [];
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((_fn: unknown, ms?: number) => {
      delays.push(ms);
      return { unref: () => undefined };
    }) as never);
    try {
      await startWith(1234);
      await startWith(3_000_000_000);
      expect(delays).toEqual([1234, 2_147_483_647]);
    } finally { spy.mockRestore(); }
  });
});
