import { describe, expect, it } from 'vitest';
import { RendezvousClient } from './rendezvous.js';

const peer = (id: string) => ({ toString: () => id }) as never;

/** A stream lpStream can read one reply frame from: send() answers with the frame, as a node would. */
function replyStream() {
  const reply = new TextEncoder().encode(JSON.stringify({ v: 1, peers: [] }));
  const frame = new Uint8Array(reply.length + 1);
  frame[0] = reply.length; // varint length, under 128
  frame.set(reply, 1);
  const stream = new EventTarget() as EventTarget & Record<string, unknown>;
  stream.log = Object.assign(() => undefined, { error: () => undefined });
  stream.remoteWriteStatus = 'writable';
  stream.readBufferLength = 0;
  stream.closeRead = () => undefined;
  stream.push = () => undefined;
  stream.send = () => {
    queueMicrotask(() => {
      const evt = new Event('message') as Event & { data: Uint8Array };
      evt.data = frame;
      stream.dispatchEvent(evt);
    });
    return true;
  };
  stream.close = async () => undefined;
  stream.abort = () => undefined;
  return stream;
}

describe('rendezvous client peer memory', () => {
  it('forgets the least recently seen refusing peer past the cap instead of growing for good', async () => {
    const peers = Array.from({ length: 1025 }, (_, i) => peer(`peer-${i}`));
    const node = {
      peerId: peer('self'),
      getPeers: () => peers,
      getConnections: () => [],
      dialProtocol: async () => {
        const err = new Error('unsupported');
        err.name = 'UnsupportedProtocolError';
        throw err;
      },
      peerStore: { merge: async () => undefined },
    };
    const client = new RendezvousClient(node as never);
    for (const p of peers) await client.ask(p, 'key1234567', null, 1_000);
    // peer-0 was evicted, so it is a candidate again; the newest refuser is still remembered.
    const candidates = client.candidates().map(String);
    expect(candidates).toContain('peer-0');
    expect(candidates).not.toContain('peer-1024');
  });

  it('caps the remembered servers the same way', async () => {
    const node = {
      peerId: peer('self'),
      getPeers: () => [],
      getConnections: () => [{ status: 'open', limits: undefined, newStream: async () => replyStream() }],
      peerStore: { merge: async () => undefined },
    };
    const client = new RendezvousClient(node as never);
    for (let i = 0; i <= 1024; i++) await client.ask(peer(`peer-${i}`), 'key1234567', null, 1_000);
    expect(client.servers.size).toBe(1024);
    expect(client.servers.has('peer-0')).toBe(false);
    expect(client.servers.has('peer-1024')).toBe(true);
  });
});
