import { describe, expect, it } from 'vitest';
import { Messenger } from './messaging.js';

function messenger(): Messenger {
  return new Messenger({} as never, {
    ghostId: 'someone',
    identityRecord: async () => { throw new Error('not used'); },
    onMessage: async () => true,
  });
}

describe('Messenger with a malformed peer id', () => {
  it('identityFrom resolves null instead of throwing', async () => {
    // The documented answer for a peer that does not answer is null; a peer id that
    // does not even parse used to throw out of the call instead.
    await expect(messenger().identityFrom('not-a-peer')).resolves.toBeNull();
  });

  it('deliverTo reports unreachable instead of throwing', async () => {
    const env = { id: 'm1', to: 'someone', from: 'sender', sig: 'sig' } as never;
    await expect(messenger().deliverTo('not-a-peer', env)).resolves.toMatchObject({ ok: false, reason: 'unreachable' });
  });
});
