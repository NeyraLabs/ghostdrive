import { describe, expect, it } from 'vitest';
import { releaseOnDisconnect } from '../relayReservations.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('releaseOnDisconnect', () => {
  it('releases the reservation even when clearing its signal throws', async () => {
    const peer = { toString: () => 'peer1' };
    const table = new Map([[peer, { signal: { clear: () => { throw new Error('clear boom'); } } }]]);
    const handlers = new Map<string, (e: { detail: unknown }) => void>();
    const libp2p = {
      services: { relay: { reservations: table } },
      getConnections: () => [],
      addEventListener: (name: string, fn: (e: { detail: unknown }) => void) => { handlers.set(name, fn); },
      removeEventListener: () => undefined,
    };
    const stop = releaseOnDisconnect(libp2p as never, 5);
    handlers.get('peer:disconnect')!({ detail: peer });
    await wait(40);
    expect(table.size).toBe(0);
    stop();
  });
});
