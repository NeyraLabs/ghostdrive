import { describe, expect, it } from 'vitest';
import { NodeMemory } from '../memory.js';

describe('NodeMemory.start', () => {
  it('starting twice does not leak a document-change subscription past stop', async () => {
    let subscriptions = 0;
    let unsubscriptions = 0;
    const memory = new NodeMemory({
      keys: { keyId: 'start-test' },
      docs: {
        onChange: () => {
          subscriptions += 1;
          return () => { unsubscriptions += 1; };
        },
      },
      reader: {},
      listFiles: async () => [],
      store: { read: async () => null, write: async () => undefined },
      embedder: { embed: async () => [] },
      settleMs: 60_000,
    } as never);
    await memory.start();
    await memory.start();
    expect(subscriptions).toBe(1);
    await memory.stop();
    expect(unsubscriptions).toBe(1);
    // A start after a stop still works.
    await memory.start();
    expect(subscriptions).toBe(2);
    await memory.stop();
    expect(unsubscriptions).toBe(2);
  });
});
