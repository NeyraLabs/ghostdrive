import { describe, expect, it } from 'vitest';
import { NodeMemory } from '../memory.js';

function fakeMemory(storeRead: () => Promise<null>) {
  const counts = { subscriptions: 0, unsubscriptions: 0, listFiles: 0 };
  const memory = new NodeMemory({
    keys: { keyId: 'stop-test' },
    docs: {
      get: async () => ({}),
      onChange: () => { counts.subscriptions += 1; return () => { counts.unsubscriptions += 1; }; },
    },
    reader: {},
    listFiles: async () => { counts.listFiles += 1; return []; },
    store: { read: storeRead, write: async () => undefined },
    embedder: { embed: async () => [] },
    settleMs: 60_000,
  } as never);
  return { memory, counts };
}

describe('NodeMemory.stop', () => {
  it('a reindex after stop runs no pass, and a start after stop works again', async () => {
    const { memory, counts } = fakeMemory(async () => null);
    await memory.start();
    await memory.stop();
    expect(counts.unsubscriptions).toBe(1);
    await memory.reindex();
    expect(counts.listFiles).toBe(0); // no pass (and no snapshot write) after stop
    await memory.start();
    await memory.reindex();
    expect(counts.listFiles).toBe(1);
    await memory.stop();
  });

  it('stopping while start is still loading does not subscribe or schedule afterwards', async () => {
    let release!: (v: null) => void;
    const gate = new Promise<null>((r) => { release = r; });
    const { memory, counts } = fakeMemory(() => gate);
    const starting = memory.start();
    await memory.stop();
    release(null);
    await starting;
    expect(counts.subscriptions).toBe(0);
  });
});
