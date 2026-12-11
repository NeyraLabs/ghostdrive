import { describe, expect, it } from 'vitest';
import { vaultAnchoredDigest, vaultDigest, type RootMessage } from '../miningEpoch.js';

const VAULT = '0x00000000000000000000000000000000000000a1';
const ZERO32 = `0x${'00'.repeat(32)}` as const;
const root = (over: Partial<RootMessage> = {}): RootMessage => ({
  epoch: 1n, root: ZERO32, cumulativeTotal: 5n, proofHash: ZERO32,
  prevEpoch: 0n, prevRoot: ZERO32, validUntil: 100n, ...over,
});

describe('vault digest bytes32 fields', () => {
  it('accepts a well-formed message', () => {
    expect(vaultDigest(1n, VAULT, root())).toMatch(/^0x[0-9a-f]{64}$/);
    expect(vaultAnchoredDigest(1n, VAULT, { ...root(), registryHead: ZERO32 })).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('refuses a root that is not 32-byte hex instead of reading it as the zero root', () => {
    // 'zz' used to parse as the zero byte, so this root spelled the all-zero root's digest
    expect(() => vaultDigest(1n, VAULT, root({ root: `0x${'zz'.repeat(32)}` as never }))).toThrow(/root must be 32-byte hex/);
    expect(() => vaultDigest(1n, VAULT, root({ proofHash: '0x1234' as never }))).toThrow(/proofHash must be 32-byte hex/);
    expect(() => vaultDigest(1n, VAULT, root({ prevRoot: `0x${'11'.repeat(33)}` as never }))).toThrow(/prevRoot must be 32-byte hex/);
    expect(() => vaultAnchoredDigest(1n, VAULT, { ...root(), registryHead: '0x' as never })).toThrow(/registryHead must be 32-byte hex/);
  });
});
