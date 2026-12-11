import { describe, expect, it } from 'vitest';
import { Messenger } from './messaging.js';

/** A Messenger whose DHT answers with twenty providers; counts how often it was asked. */
function messenger(): { m: Messenger; asked: () => number } {
  let asked = 0;
  const node = {
    peerId: { equals: () => false },
    peerStore: { merge: async () => undefined },
    contentRouting: {
      findProviders: async function* () {
        asked += 1;
        for (let i = 0; i < 20; i++) {
          yield { id: { equals: () => false, toString: () => `peer${i}` }, multiaddrs: [] };
        }
      },
    },
  };
  const m = new Messenger(node as never, {
    ghostId: 'someone',
    identityRecord: async () => { throw new Error('not used'); },
    onMessage: async () => true,
  });
  return { m, asked: () => asked };
}

describe('Messenger.providers limit', () => {
  it('a limit of zero asks nobody and returns nobody', async () => {
    const { m, asked } = messenger();
    expect(await m.providers('someone', 0)).toEqual([]);
    expect(await m.providers('someone', -1)).toEqual([]);
    expect(asked()).toBe(0);
  });

  it('a fractional limit rounds down and NaN is the default limit', async () => {
    const { m } = messenger();
    expect(await m.providers('someone', 2.5)).toHaveLength(2);
    expect(await m.providers('someone', Number.NaN)).toHaveLength(8);
    expect(await m.providers('someone')).toHaveLength(8);
  });
});
