import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stop: vi.fn(async () => undefined),
  exchangeStop: vi.fn(async () => undefined),
}));

vi.mock('libp2p', () => ({
  createLibp2p: async () => ({
    peerId: { toString: () => 'me' },
    services: { pubsub: {} },
    getMultiaddrs: () => [],
    dial: async () => undefined,
    stop: h.stop,
  }),
}));
vi.mock('@libp2p/websockets', () => ({ webSockets: () => ({}) }));
vi.mock('@libp2p/webrtc', () => ({ webRTC: () => ({}) }));
vi.mock('@libp2p/circuit-relay-v2', () => ({ circuitRelayTransport: () => ({}) }));
vi.mock('@chainsafe/libp2p-noise', () => ({ noise: () => ({}) }));
vi.mock('@chainsafe/libp2p-yamux', () => ({ yamux: () => ({}) }));
vi.mock('@libp2p/identify', () => ({ identify: () => ({}) }));
vi.mock('@libp2p/ping', () => ({ ping: () => ({}) }));
vi.mock('@libp2p/kad-dht', () => ({ kadDHT: () => ({}), passthroughMapper: (x: unknown) => x }));
vi.mock('@libp2p/bootstrap', () => ({ bootstrap: () => ({}) }));
vi.mock('@libp2p/gossipsub', () => ({ gossipsub: () => ({}) }));
vi.mock('@multiformats/multiaddr', () => ({ multiaddr: (s: string) => s }));
vi.mock('@libp2p/crypto/keys', () => ({ generateKeyPairFromSeed: async () => ({}) }));
vi.mock('@libp2p/peer-id', () => ({ peerIdFromPrivateKey: () => ({ toString: () => 'me' }) }));
vi.mock('@ghostdrive/protocol', () => ({
  VerifyingBlockstore: class { constructor(readonly inner: unknown) {} },
}));
vi.mock('./exchange.js', () => ({
  BlockExchange: class {
    async start(): Promise<void> { throw new Error('handle failed'); }
    stop = h.exchangeStop;
  },
}));
vi.mock('./networkBlockstore.js', () => ({ NetworkBlockstore: class {} }));
vi.mock('./dialPolicy.js', () => ({ pageMayDial: () => true }));

import { createBrowserPeer } from './peer.js';

describe('a browser peer that fails to start', () => {
  it('is stopped again, so it does not keep running unseen', async () => {
    await expect(createBrowserPeer({ blocks: {} as never })).rejects.toThrow('handle failed');
    expect(h.exchangeStop).toHaveBeenCalledTimes(1);
    expect(h.stop).toHaveBeenCalledTimes(1);
  });
});
