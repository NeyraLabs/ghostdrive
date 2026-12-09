import { describe, expect, it } from 'vitest';
import { vaultAnchoredDigest, vaultDigest, vaultNoteClaimDigest, type RootMessage } from '../miningEpoch.js';

const VAULT = '0x00000000000000000000000000000000000000a1';
const ZERO32 = `0x${'00'.repeat(32)}` as const;
const root = (over: Partial<RootMessage> = {}): RootMessage => ({
  epoch: 1n, root: ZERO32, cumulativeTotal: 5n, proofHash: ZERO32,
  prevEpoch: 0n, prevRoot: ZERO32, validUntil: 100n, ...over,
});

describe('vault digest range validation', () => {
  it('accepts in-range values, including the uint64 maximum', () => {
    expect(vaultDigest(1n, VAULT, root({ epoch: 2n ** 64n - 1n }))).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('rejects epoch, prevEpoch and validUntil outside uint64', () => {
    for (const over of [{ epoch: -1n }, { epoch: 2n ** 64n }, { prevEpoch: -1n }, { prevEpoch: 2n ** 64n }, { validUntil: -1n }, { validUntil: 2n ** 64n }]) {
      expect(() => vaultDigest(1n, VAULT, root(over))).toThrow(RangeError);
      expect(() => vaultAnchoredDigest(1n, VAULT, { ...root(over), registryHead: ZERO32 })).toThrow(RangeError);
    }
  });

  it('rejects a negative cumulative total and note-claim epoch/amount out of range', () => {
    expect(() => vaultDigest(1n, VAULT, root({ cumulativeTotal: -5n }))).toThrow(RangeError);
    expect(() => vaultNoteClaimDigest(1n, VAULT, { epoch: 2n ** 64n, amount: 1n, recipient: VAULT })).toThrow(RangeError);
    expect(() => vaultNoteClaimDigest(1n, VAULT, { epoch: 1n, amount: -1n, recipient: VAULT })).toThrow(RangeError);
  });
});
