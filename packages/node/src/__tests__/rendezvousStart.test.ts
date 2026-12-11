import { afterEach, describe, expect, it, vi } from 'vitest';
import { RendezvousServer } from '../rendezvous.js';

describe('RendezvousServer.start', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('starting twice does not leak a sweep timer past stop', async () => {
    vi.useFakeTimers();
    const handle = vi.fn(async () => undefined);
    const unhandle = vi.fn(async () => undefined);
    const server = new RendezvousServer({ handle, unhandle } as never);
    await server.start();
    await server.start();
    expect(handle).toHaveBeenCalledTimes(1);
    await server.stop();
    expect(vi.getTimerCount()).toBe(0);
    // A start after a stop still works.
    await server.start();
    expect(handle).toHaveBeenCalledTimes(2);
    await server.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
