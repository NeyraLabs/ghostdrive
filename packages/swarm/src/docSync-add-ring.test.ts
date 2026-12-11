import { describe, expect, it } from 'vitest';
import { DocSync, type SyncRing } from './docSync.js';

const ring = (keyId: string): SyncRing => ({
  keys: { keyId } as unknown as SyncRing['keys'],
  localHeads: async () => [],
  onRemote: async () => undefined,
});

const primaryOf = (sync: DocSync): SyncRing =>
  (sync as unknown as { primary: SyncRing }).primary;

describe('replacing a sync ring', () => {
  it('replacing the primary ring replaces the ring exchange() defaults to', () => {
    const node = { peerId: { toString: () => 'me' } } as never;
    const sync = new DocSync(node, { ...ring('primary'), presenceEveryMs: 0 });
    const replacement = ring('primary');

    sync.addRing(replacement);

    // discover()/presence()/announce() walk the rings map, so they already saw the new ring;
    // the default ring must be the same one, not the replaced ring's keys and heads.
    expect(primaryOf(sync)).toBe(replacement);
  });

  it('adding another ring leaves the primary ring in place', () => {
    const node = { peerId: { toString: () => 'me' } } as never;
    const primary = ring('primary');
    const sync = new DocSync(node, { ...primary, presenceEveryMs: 0 });
    sync.addRing(ring('group'));
    expect(primaryOf(sync)).toBe(primary);
  });
});
