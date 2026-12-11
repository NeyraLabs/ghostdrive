import { describe, expect, it, vi } from 'vitest';
import { BlockExchange, BLOCK_PROTOCOL } from './exchange.js';

describe('serving one block', () => {
  it('aborts a reply the peer never reads instead of holding the inbound stream for good', async () => {
    let handler: ((stream: never, connection: never) => void) | undefined;
    const node = {
      handle: async (_protocol: string, h: typeof handler) => { handler = h; },
      unhandle: async () => undefined,
    };
    const exchange = new BlockExchange(node as never, {} as never, { protocols: [BLOCK_PROTOCOL], serveWriteTimeoutMs: 50 });
    await exchange.start();
    // A stream whose send() reports backpressure and never drains: the reply write waits for 'drain'.
    const stream = new EventTarget() as EventTarget & Record<string, unknown>;
    stream.log = Object.assign(() => undefined, { error: () => undefined });
    stream.remoteWriteStatus = 'writable';
    stream.readBufferLength = 0;
    stream.closeRead = () => undefined;
    stream.push = () => undefined;
    stream.send = () => false;
    stream.close = async () => undefined;
    stream.abort = vi.fn();
    handler!(stream as never, { remotePeer: { toString: () => 'peer-1' } } as never);
    // One length-prefixed request frame: the CID 'x' (not a CID, answered "not found").
    const evt = new Event('message') as Event & { data: Uint8Array };
    evt.data = Uint8Array.of(1, 0x78);
    stream.dispatchEvent(evt);
    await vi.waitFor(() => expect(stream.abort).toHaveBeenCalled());
  });
});
