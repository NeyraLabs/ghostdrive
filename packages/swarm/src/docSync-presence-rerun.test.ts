import { describe, expect, it } from 'vitest';
import { DocSync } from './docSync.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

describe('DocSync presence rounds', () => {
  it('registers fresh heads announced while a presence round was already running', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const node = {
      peerId: { toString: () => 'self' },
      getPeers: () => [],
      getMultiaddrs: () => [],
      handle: async () => undefined,
      unhandle: async () => undefined,
      contentRouting: { provide: async () => undefined, findProviders: async function* () { /* none */ } },
      peerStore: { merge: async () => undefined },
    };
    const ring = {
      keys: {
        keyId: 'primary',
        rendezvous: async () => new Uint8Array(32).fill(7),
        sealSync: async () => new Uint8Array([1]),
        openSync: async () => { throw new Error('not this ring'); },
      },
      localHeads: async () => [],
      onRemote: async () => undefined,
    };
    const sync = new DocSync(node as never, { ...ring, presenceEveryMs: 5_000 } as never);
    (sync as unknown as { running: boolean }).running = true;
    sync.rendezvous.candidates = () => [{ toString: () => 'server' }] as never;
    sync.rendezvous.ask = async () => {
      calls += 1;
      if (calls <= 2) await gate; // today + yesterday asks of the first round
      return [];
    };

    const first = sync.presence();
    await sleep(20);
    await sync.announce(); // a local change while the round is in flight
    release();
    await first;
    await sleep(50);
    // A second round (today + yesterday again) registers the fresh blob instead of
    // leaving the node's table stale until the next timer round.
    expect(calls).toBe(4);
  });
});
