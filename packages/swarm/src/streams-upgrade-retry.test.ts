import { describe, expect, it, vi } from 'vitest';
import { upgradeDirect } from './streams.js';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('upgradeDirect before a WebRTC address is known', () => {
  it('does not burn the retry window when the peer store has no WebRTC address yet', async () => {
    let addrs: string[] = [];
    const dial = vi.fn(async () => undefined);
    const node = {
      getConnections: () => [{ status: 'open', limits: { bytes: 1 } }],
      peerStore: { get: async () => ({ addresses: addrs.map((a) => ({ multiaddr: { toString: () => a } })) }) },
      dial,
    } as never as Parameters<typeof upgradeDirect>[0] & { dial: typeof dial };
    const peer = { toString: () => 'peer-no-webrtc-addr-yet' } as never;

    // First stream over the relay: identify has not delivered a WebRTC address yet, so nothing is dialled.
    expect(upgradeDirect(node, peer, 1_000)).toBe(true);
    await tick();
    expect(dial).not.toHaveBeenCalled();

    // The address arrives a second later: the next stream must still try, not wait out the five minutes.
    addrs = ['/dns4/relay/tcp/443/wss/p2p/R/p2p-circuit/webrtc/p2p/P'];
    expect(upgradeDirect(node, peer, 2_000)).toBe(true);
    await vi.waitFor(() => expect(dial).toHaveBeenCalledTimes(1));

    // A real dial attempt does burn the window.
    await tick();
    expect(upgradeDirect(node, peer, 3_000)).toBe(false);
  });

  it('concurrent calls share one lookup instead of dialling twice', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const dial = vi.fn(async () => undefined);
    const node = {
      getConnections: () => [{ status: 'open', limits: { bytes: 1 } }],
      peerStore: {
        get: async () => {
          await gate;
          return { addresses: [{ multiaddr: { toString: () => '/dns4/relay/tcp/443/wss/p2p/R/p2p-circuit/webrtc/p2p/P' } }] };
        },
      },
      dial,
    } as never as Parameters<typeof upgradeDirect>[0] & { dial: typeof dial };
    const peer = { toString: () => 'peer-concurrent-upgrade' } as never;

    expect(upgradeDirect(node, peer, 1_000)).toBe(true);
    expect(upgradeDirect(node, peer, 1_000)).toBe(false);
    release();
    await vi.waitFor(() => expect(dial).toHaveBeenCalledTimes(1));
  });
});
