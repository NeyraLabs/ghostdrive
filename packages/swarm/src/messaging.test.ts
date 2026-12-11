import { describe, expect, it, vi } from 'vitest';

vi.mock('@libp2p/utils', () => ({
  lpStream: (stream: { frame: Uint8Array; writes: Uint8Array[] }) => ({
    read: async () => stream.frame,
    write: async (bytes: Uint8Array) => { stream.writes.push(bytes); },
  }),
}));
vi.mock('@ghostdrive/protocol', () => ({
  base32Decode: () => new Uint8Array(),
  base32Encode: () => 'receipt',
  identityCid: async () => 'bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq',
  publicKeyOf: () => new Uint8Array(),
  verifyEnvelope: async () => true,
  verifyIdentityRecord: async () => false,
  verifySignature: async () => false,
}));
vi.mock('./streams.js', () => ({ openStream: async () => { throw new Error('unused'); } }));

import { Messenger, MESSAGE_PROTOCOL } from './messaging.js';

describe('receiving a message', () => {
  it('answers ok without a receipt when the signer fails, instead of aborting a stored delivery', async () => {
    const handlers = new Map<string, (stream: unknown, connection: unknown) => void>();
    const node = {
      peerId: { toString: () => 'me' },
      handle: async (protocol: string, fn: (stream: unknown, connection: unknown) => void) => { handlers.set(protocol, fn); },
      unhandle: async () => undefined,
      contentRouting: { provide: async () => undefined },
    };
    const messenger = new Messenger(node as never, {
      ghostId: 'ghost',
      identityRecord: async () => ({}) as never,
      onMessage: async () => true,
      sign: async () => { throw new Error('key unavailable'); },
      announceEveryMs: 60_000,
    });
    await messenger.start();
    const envelope = { id: 'm1', to: 'ghost', from: 'sender', sig: 'sig' };
    const stream = {
      frame: new TextEncoder().encode(JSON.stringify(envelope)),
      writes: [] as Uint8Array[],
      close: vi.fn(async () => undefined),
      abort: vi.fn(),
    };
    handlers.get(MESSAGE_PROTOCOL)?.(stream, { remotePeer: { toString: () => 'peer' } });
    await vi.waitFor(() => expect(stream.writes).toHaveLength(1));
    expect(JSON.parse(new TextDecoder().decode(stream.writes[0]))).toEqual({ ok: true });
    expect(stream.abort).not.toHaveBeenCalled();
    expect(messenger.stats.received).toBe(1);
    await messenger.stop();
  });
});
