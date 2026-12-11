import { describe, expect, it } from 'vitest';
import { DocSync, type SyncRing } from './docSync.js';

const ring = (keyId: string): SyncRing => ({
  keys: { keyId } as unknown as SyncRing['keys'],
  localHeads: async () => [],
  onRemote: async () => undefined,
});

describe('removing a sync ring', () => {
  it('drops peers only that ring knew from the siblings union, and keeps peers another ring knows', async () => {
    const node = { peerId: { toString: () => 'me' } } as never;
    const primary = ring('primary');
    const sync = new DocSync(node, { ...primary, presenceEveryMs: 0 });
    const group = ring('group');
    sync.addRing(group);
    const internals = sync as unknown as { accept(r: SyncRing, a: unknown, p: unknown): Promise<void> };
    const peer = (id: string) => ({ toString: () => id });
    await internals.accept(group, { v: 1, docs: [] }, peer('only-group'));
    await internals.accept(group, { v: 1, docs: [] }, peer('both'));
    await internals.accept(primary, { v: 1, docs: [] }, peer('both'));
    expect([...sync.siblings].sort()).toEqual(['both', 'only-group']);

    sync.removeRing('group');

    expect([...sync.siblings]).toEqual(['both']);
    expect([...sync.siblingsOf('group')]).toEqual([]);
    expect([...sync.siblingsOf('primary')]).toEqual(['both']);
  });
});
