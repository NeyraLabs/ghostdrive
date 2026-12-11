import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { pipe } from '../mesh.js';

/** A stream yielding one chunk, and a socket whose buffer is always full. */
function fakePair(): { stream: never; socket: EventEmitter & { destroyed: boolean; ended: boolean } } {
  const stream = {
    send: () => true,
    onDrain: async () => undefined,
    close: async () => undefined,
    abort: () => undefined,
    async *[Symbol.asyncIterator]() { yield new Uint8Array([1, 2, 3]); },
  };
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    ended: false,
    write: () => false, // buffer full: pipe waits for 'drain'
    pause: () => undefined,
    resume: () => undefined,
    end() { this.ended = true; },
    destroy() { this.destroyed = true; },
  });
  return { stream: stream as never, socket: socket as never };
}

describe('mesh pipe', () => {
  it('does not hang when the socket closes while its buffer is full', async () => {
    const { stream, socket } = fakePair();
    const done = pipe(stream, socket as never);
    await new Promise((r) => setTimeout(r, 20)); // let pipe reach the drain wait
    socket.destroyed = true;
    socket.emit('close'); // the client went away: 'drain' will never come
    await expect(Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('pipe hung')), 1000))])).resolves.toBeUndefined();
  });

  it('still finishes normally when the socket drains', async () => {
    const { stream, socket } = fakePair();
    const done = pipe(stream, socket as never);
    await new Promise((r) => setTimeout(r, 20));
    socket.emit('drain');
    await done;
    expect(socket.ended).toBe(true);
  });
});
