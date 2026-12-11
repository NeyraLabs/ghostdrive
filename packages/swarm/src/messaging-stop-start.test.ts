import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_PROTOCOL, MESSAGE_PROTOCOL, Messenger } from './messaging.js';

describe('Messenger stop during start', () => {
  it('does not leave a handler and the announce timer running on a stopped messenger', async () => {
    const handled: string[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gated = true;
    const node = {
      handle: vi.fn(async (protocol: string) => {
        if (protocol === MESSAGE_PROTOCOL && gated) await gate;
        handled.push(protocol);
      }),
      unhandle: vi.fn(async (protocol: string) => {
        const at = handled.indexOf(protocol);
        if (at >= 0) handled.splice(at, 1);
      }),
      contentRouting: { provide: vi.fn(async () => undefined) },
    };
    const messenger = new Messenger(node as never, {
      ghostId: 'test-ghost',
      identityRecord: async () => ({}) as never,
      onMessage: async () => true,
      announceEveryMs: 60_000,
    });

    const starting = messenger.start();
    await vi.waitFor(() => expect(node.handle).toHaveBeenCalledWith(MESSAGE_PROTOCOL, expect.anything(), expect.anything()));
    const stopping = messenger.stop();
    gated = false;
    release?.();
    await starting;
    await stopping;
    // The stop landed while the message handler was still registering: it must not
    // survive the stop, and a later stop must not be the only way to clear it.
    expect(handled).toEqual([]);

    // And the messenger can be started again afterwards.
    await messenger.start();
    expect(handled).toEqual([IDENTITY_PROTOCOL, MESSAGE_PROTOCOL]);
    await messenger.stop();
    expect(handled).toEqual([]);
  });
});
