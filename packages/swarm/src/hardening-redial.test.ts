import { describe, expect, it, vi } from 'vitest';
import { redialBootstrap } from './hardening.js';

describe('redialBootstrap', () => {
  it('dials a duplicated bootstrap address once, and not again while that dial is still in flight', async () => {
    vi.useFakeTimers();
    try {
      const relay = '/dns4/relay.example/tcp/443/tls/ws/p2p/12D3KooWRBGumkWJ6AkHZKQ2RpNob6uakHfR9r5eP4PTBuwadUgN';
      let dials = 0;
      let release: (() => void) | undefined;
      const fake = {
        getConnections: () => [],
        dial: () => { dials += 1; return new Promise((resolve) => { release = () => resolve({}); }); },
      };
      // The same address twice (a config list merged with the public relays), and a dial that
      // outlasts the interval: three ticks used to start six dials to the one peer.
      const stop = redialBootstrap(fake as never, [relay, relay], 60_000);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(dials).toBe(1);
      release?.();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(dials).toBe(2); // settled and still unconnected: the next tick tries again
      stop();
    } finally { vi.useRealTimers(); }
  });
});
