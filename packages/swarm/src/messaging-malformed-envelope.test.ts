import { describe, expect, it, vi } from 'vitest';
import { Messenger } from './messaging.js';

describe('a malformed envelope', () => {
  it('whose addressee is not a string is refused with a reply, not an aborted stream', async () => {
    const onMessage = vi.fn(async () => true);
    const messenger = new Messenger({} as never, {
      ghostId: 'ghost-id',
      identityRecord: async () => { throw new Error('not asked'); },
      onMessage,
    });
    const payload = new TextEncoder().encode(JSON.stringify({ to: 123 }));
    const framed = new Uint8Array(payload.length + 1);
    framed[0] = payload.length; // length-prefixed frame, payload is under 128 bytes
    framed.set(payload, 1);
    const written: Uint8Array[] = [];
    let closed = false;
    let aborted = false;
    const stream = {
      source: (async function* () { yield framed; })(),
      sink: async (src: AsyncIterable<Uint8Array>) => {
        for await (const chunk of src) written.push(chunk.subarray());
      },
      close: async () => { closed = true; },
      abort: () => { aborted = true; },
    };
    const receive = (messenger as unknown as { receive(s: unknown, from: unknown): Promise<void> }).receive.bind(messenger);
    await receive(stream, { toString: () => 'peer-x' });
    const reply = new Uint8Array(written.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of written) { reply.set(chunk, at); at += chunk.length; }
    expect(JSON.parse(new TextDecoder().decode(reply.subarray(1, 1 + reply[0]!)))).toEqual({ ok: false, error: 'not for this peer' });
    expect(closed).toBe(true);
    expect(aborted).toBe(false);
    expect(messenger.stats.refused).toBe(1);
    expect(onMessage).not.toHaveBeenCalled();
  });
});
