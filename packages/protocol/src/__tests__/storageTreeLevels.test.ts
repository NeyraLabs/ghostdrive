import { describe, expect, it } from 'vitest';
import { SEGMENT_SIZE, StorageTree, verifySegmentProof } from '../storageProof.js';

describe('StorageTree.levels', () => {
  it('hands out a deep copy, so mutating it cannot corrupt the root or later proofs', async () => {
    const block = new Uint8Array(SEGMENT_SIZE * 3).map((_, i) => i % 251);
    const tree = await StorageTree.build([block]);
    const commitment = tree.commitment();

    const levels = tree.levels;
    expect(levels.map((level) => level.length)).toEqual([3, 2, 1]);
    const leaf = levels[0]?.[0] as Uint8Array;
    leaf[0] = (leaf[0] as number) ^ 0xff;
    levels.pop();
    levels[0] = [];

    expect(tree.segmentCount).toBe(3);
    expect(tree.commitment()).toEqual(commitment);
    expect(await verifySegmentProof(commitment, tree.prove(1))).toBe(true);
    // a fresh read still shows the real levels
    expect(tree.levels.map((level) => level.length)).toEqual([3, 2, 1]);
  });
});
