import { describe, expect, it, vi } from 'vitest';
import { redialBootstrap } from './hardening.js';

const RELAY = '/dns4/relay.example/tcp/443/tls/ws/p2p/12D3KooWRBGumkWJ6AkHZKQ2RpNob6uakHfR9r5eP4PTBuwadUgN';

describe('redialBootstrap interval', () => {
  it('falls back to a minute for an unusable interval instead of dialling every millisecond', async () => {
    vi.useFakeTimers();
    try {
      for (const everyMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        const dials: string[] = [];
        const fake = { getConnections: () => [], dial: async (a: { toString(): string }) => { dials.push(a.toString()); return {}; } };
        const stop = redialBootstrap(fake, [RELAY], everyMs);
        await vi.advanceTimersByTimeAsync(59_999);
        expect(dials, String(everyMs)).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(dials, String(everyMs)).toEqual([RELAY]);
        stop();
      }
    } finally { vi.useRealTimers(); }
  });

  it('clamps an interval past the timer limit instead of overflowing to a millisecond', async () => {
    vi.useFakeTimers();
    try {
      const dials: string[] = [];
      const fake = { getConnections: () => [], dial: async (a: { toString(): string }) => { dials.push(a.toString()); return {}; } };
      const stop = redialBootstrap(fake, [RELAY], 3_000_000_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toEqual([]);
      stop();
    } finally { vi.useRealTimers(); }
  });
});
