import { describe, expect, it } from 'vitest';
import { groupNoteSources, groupRef, parseRef } from '../memory/memorySources.js';

describe('group refs', () => {
  it('a group id containing a slash round-trips instead of being read as another group and kind', () => {
    for (const groupId of ['family/2026', 'a%b', 'sp ace', 'a:b', 'plain']) {
      expect(parseRef(groupRef(groupId, 'note:n1'))).toEqual({ groupId, kind: 'note', id: 'n1' });
    }
    const source = groupNoteSources({ id: 'family/2026', name: 'Family' }, { n1: { title: 'Plan', body: 'meet', updated: 1 } })[0]!;
    expect(parseRef(source.ref)).toEqual({ groupId: 'family/2026', kind: 'note', id: 'n1' });
  });

  it('a plain group ref written before the encoding still parses as itself', () => {
    expect(parseRef('group:plain/note:n1')).toEqual({ groupId: 'plain', kind: 'note', id: 'n1' });
    expect(parseRef('note:n1')).toEqual({ kind: 'note', id: 'n1' });
  });
});
