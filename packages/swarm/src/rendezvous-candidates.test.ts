import { describe, expect, it } from 'vitest';
import { RendezvousClient } from './rendezvous.js';

const peer = (id: string) => ({ toString: () => id, equals: (o: { toString(): string }) => o.toString() === id });

describe('rendezvous candidates', () => {
  it('asks a never-asked peer before peers whose last ask failed', async () => {
    const peers = [peer('p0'), peer('p1'), peer('p2'), peer('p3')];
    const node = {
      peerId: peer('self'),
      getPeers: () => peers,
      getConnections: () => [],
      dialProtocol: async () => { throw new Error('dial timed out'); },
      peerStore: { merge: async () => undefined },
    };
    const client = new RendezvousClient(node as never);
    // The first three peers only ever time out: they must not keep the presence slots
    // round after round while the fourth, never asked, might be a working node.
    for (const p of peers.slice(0, 3)) await client.ask(p as never, 'key1234567', null, 1_000);
    expect(client.candidates().map(String)).toEqual(['p3', 'p0', 'p1', 'p2']);
  });
});
