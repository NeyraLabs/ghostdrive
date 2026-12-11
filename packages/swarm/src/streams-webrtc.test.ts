import { describe, expect, it, vi } from 'vitest';
import { upgradeDirect } from './streams.js';

function node(addrs: string[]) {
  const dial = vi.fn(async () => undefined);
  const get = vi.fn(async () => ({ addresses: addrs.map((a) => ({ multiaddr: { toString: () => a } })) }));
  return {
    dial,
    get,
    getConnections: () => [{ status: 'open', limits: { bytes: 1 } }],
    peerStore: { get },
  };
}

describe('upgradeDirect address choice', () => {
  it('dials WebRTC components, not a host whose name starts with webrtc', async () => {
    const relayed = '/dns4/relay.example/tcp/443/wss/p2p/R/p2p-circuit/webrtc/p2p/P';
    const direct = '/ip4/203.0.113.7/udp/9/webrtc-direct/p2p/P';
    const n = node(['/dns4/webrtc.example.com/tcp/443/wss/p2p/R', relayed, direct]);
    expect(upgradeDirect(n as never, { toString: () => 'peer-webrtc-host' } as never, 1_000)).toBe(true);
    await vi.waitFor(() => expect(n.dial).toHaveBeenCalledTimes(1));
    const dialed = (n.dial.mock.calls[0] as unknown as [{ toString(): string }[]])[0].map((m) => m.toString());
    expect(dialed).toEqual([relayed, direct]);
  });

  it('does not dial at all when the only address is a webrtc-named wss host', async () => {
    const n = node(['/dns4/webrtc.example.com/tcp/443/wss/p2p/R']);
    expect(upgradeDirect(n as never, { toString: () => 'peer-webrtc-only' } as never, 1_000)).toBe(true);
    await vi.waitFor(() => expect(n.get).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await Promise.resolve();
    expect(n.dial).not.toHaveBeenCalled();
  });
});
