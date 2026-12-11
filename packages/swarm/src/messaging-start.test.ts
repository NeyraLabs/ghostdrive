import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_PROTOCOL, MESSAGE_PROTOCOL, Messenger } from './messaging.js';

describe('Messenger.start when registering a handler fails', () => {
  it('rolls back the handler that registered and can be started again', async () => {
    const handled: string[] = [];
    let failMessage = true;
    const node = {
      handle: vi.fn(async (protocol: string) => {
        if (protocol === MESSAGE_PROTOCOL && failMessage) throw new Error('cannot register');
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

    await expect(messenger.start()).rejects.toThrow('cannot register');
    expect(handled).toEqual([]);

    failMessage = false;
    await messenger.start();
    expect(handled).toEqual([IDENTITY_PROTOCOL, MESSAGE_PROTOCOL]);
    await messenger.stop();
    expect(handled).toEqual([]);
  });
});
