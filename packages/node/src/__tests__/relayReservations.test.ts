import { describe, expect, it } from 'vitest';
import { releaseOnDisconnect } from '../relayReservations.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('releaseOnDisconnect', () => {
  it('an unusable grace does not release the reservation at once', async () => {
    for (const graceMs of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      const peer = { toString: () => 'peer1' };
      const table = new Map([[peer, { signal: { clear: () => undefined } }]]);
      const handlers = new Map<string, (e: { detail: unknown }) => void>();
      const libp2p = {
        services: { relay: { reservations: table } },
        getConnections: () => [],
        addEventListener: (name: string, fn: (e: { detail: unknown }) => void) => { handlers.set(name, fn); },
        removeEventListener: () => undefined,
      };
      const stop = releaseOnDisconnect(libp2p as never, graceMs);
      handlers.get('peer:disconnect')!({ detail: peer });
      await wait(30);
      expect(table.size, `grace ${graceMs}`).toBe(1); // the default grace applies, not setTimeout's ~1 ms
      stop();
    }
  });

  it('a usable grace still releases a gone peer', async () => {
    const peer = { toString: () => 'peer1' };
    let cleared = false;
    const table = new Map([[peer, { signal: { clear: () => { cleared = true; } } }]]);
    const handlers = new Map<string, (e: { detail: unknown }) => void>();
    const libp2p = {
      services: { relay: { reservations: table } },
      getConnections: () => [],
      addEventListener: (name: string, fn: (e: { detail: unknown }) => void) => { handlers.set(name, fn); },
      removeEventListener: () => undefined,
    };
    const stop = releaseOnDisconnect(libp2p as never, 5);
    handlers.get('peer:disconnect')!({ detail: peer });
    await wait(30);
    expect(table.size).toBe(0);
    expect(cleared).toBe(true);
    stop();
  });
});
