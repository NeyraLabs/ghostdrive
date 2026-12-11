import { describe, expect, it, vi } from 'vitest';
import { openStream, upgradeDirect } from './streams.js';

const peer = { toString: () => '12D3peer' } as never;
function node(conns: { limits: unknown }[], addrs: string[]) {
  const dial = vi.fn(async () => undefined);
  return {
    dial,
    getConnections: () => conns.map((c) => ({ ...c, status: 'open' })),
    peerStore: { get: async () => ({ addresses: addrs.map((a) => ({ multiaddr: { toString: () => a } })) }) },
  } as never as Parameters<typeof upgradeDirect>[0] & { dial: typeof dial };
}

describe('reaching a relayed peer directly after first contact', () => {
  it('tries its WebRTC address once per few minutes, and not when a direct connection is already open', async () => {
    const n = node([{ limits: { bytes: 1 } }], ['/dns4/relay/tcp/443/wss/p2p/R/p2p-circuit/webrtc/p2p/P', '/dns4/relay/tcp/443/wss/p2p/R/p2p-circuit/p2p/P']);
    expect(upgradeDirect(n, peer, 1_000)).toBe(true);
    await vi.waitFor(() => expect((n as unknown as { dial: ReturnType<typeof vi.fn> }).dial).toHaveBeenCalledTimes(1));
    const dialed = ((n as unknown as { dial: ReturnType<typeof vi.fn> }).dial.mock.calls[0]![0] as { toString(): string }[]).map((m) => m.toString());
    expect(dialed).toEqual(['/dns4/relay/tcp/443/wss/p2p/R/p2p-circuit/webrtc/p2p/P']);
    expect(upgradeDirect(n, peer, 2_000)).toBe(false);
    expect(upgradeDirect(n, peer, 1_000 + 5 * 60_000 + 1)).toBe(true);
    const direct = node([{ limits: undefined }], ['/webrtc']);
    expect(upgradeDirect(direct, { toString: () => 'other' } as never, 1_000)).toBe(false);
  });

  it('tries the next open connection when the first refuses a stream', async () => {
    const stream = { id: 'second' };
    const conns = [
      { status: 'open', limits: null, newStream: async () => { throw new Error('stream limit'); } },
      { status: 'open', limits: null, newStream: async () => stream },
    ];
    const dialProtocol = vi.fn(async () => { throw new Error('duplicate dial refused'); });
    const n = { getConnections: () => conns, dialProtocol, peerStore: { get: async () => ({ addresses: [] }) } };
    await expect(openStream(n as never, { toString: () => 'peer-2' } as never, '/ghostdrive/block/1.0.0')).resolves.toBe(stream);
    expect(dialProtocol).not.toHaveBeenCalled();
  });
});
