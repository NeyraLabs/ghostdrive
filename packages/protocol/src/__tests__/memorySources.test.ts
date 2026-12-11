import { describe, expect, it } from 'vitest';
import { fingerprintOf, groupNoteSources } from '../memory/memorySources.js';

describe('fingerprintOf', () => {
  it('changes when the group is renamed, even if the note is untouched', () => {
    const notes = { n1: { title: 'Plan', body: 'meet at dawn', updated: 100 } };
    const before = groupNoteSources({ id: 'g1', name: 'Family' }, notes)[0]!;
    const renamed = groupNoteSources({ id: 'g1', name: 'Relatives' }, notes)[0]!;
    expect(fingerprintOf(renamed)).not.toBe(fingerprintOf(before));
    expect(fingerprintOf(before)).toBe(fingerprintOf(groupNoteSources({ id: 'g1', name: 'Family' }, notes)[0]!));
  });
});
