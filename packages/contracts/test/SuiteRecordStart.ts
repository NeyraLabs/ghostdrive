import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { deploySuite, refuseBadStart } from '../scripts/lib/suite.ts';
import { deploySuiteV4 } from '../scripts/lib/suiteV4.ts';
import { deploySuiteV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ME = '0x0000000000000000000000000000000000000001' as Address;
const OTHER = '0x0000000000000000000000000000000000000002' as Address;
const HASH = `0x${'11'.repeat(32)}` as const;
// A record whose start was saved (or hand-edited) as "0n": parse() revives it to 0n, which is not
// undefined, so the old deploy kept it and ran every vault/vesting schedule from 1970.
const record = (extra: Record<string, unknown> = {}) => ({
  chainId: 31337, configHash: HASH, profile: 'test', timing: 'test', deployer: ME, start: 0n,
  contracts: {}, steps: {}, ...extra,
}) as any;
const env = {
  viem: {
    sendDeploymentTransaction: async () => { throw new Error('must not deploy'); },
    getContractAt: async () => { throw new Error('must not deploy'); },
  },
  publicClient: {
    getChainId: async () => 31337,
    getCode: async () => { throw new Error('must not deploy'); },
    getBlock: async () => ({ timestamp: 1_700_000_000n }),
  },
  deployer: { account: { address: ME }, writeContract: async () => { throw new Error('must not deploy'); } },
  artifacts: { readArtifact: async () => { throw new Error('must not deploy'); } },
} as any;
const save = () => undefined;
const want = /record start is 0, not a positive timestamp/;
const base = { chainId: 31337, timingProfile: 'test' };

describe('deployment record start', () => {
  it('refuseBadStart accepts an unset or positive start and refuses 0, negative and non-bigint', () => {
    refuseBadStart(record({ start: undefined }));
    refuseBadStart(record({ start: 1n }));
    assert.throws(() => refuseBadStart(record({ start: 0n })), want);
    assert.throws(() => refuseBadStart(record({ start: -1n })), /not a positive timestamp/);
    assert.throws(() => refuseBadStart(record({ start: 1_700_000_000 })), /not a positive timestamp/);
  });
  it('deploySuite refuses a record start of 0 before deploying anything', async () => {
    const cfg = {
      chainId: 31337, hash: HASH, profile: 'test', timingProfile: 'test', earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, devInfra: 0n, community: 0n, treasury: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuite(env, cfg, record(), save), want);
  });
  it('deploySuiteV4 refuses a record start of 0 before deploying anything', async () => {
    const cfg = {
      hash: HASH, base, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, city: 0n, community: 0n, devInfra: 0n, treasury: 0n, liquidity: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuiteV4(env, cfg, record(), save), want);
  });
  it('deploySuiteV5 refuses a record start of 0 before deploying anything', async () => {
    const cfg = {
      hash: HASH, profile: 'v5', base, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, community: 0n, faucet: 0n, liquidity: 0n, treasury: 0n, devInfra: 0n, earlyContributors: 0n },
    } as any;
    const rec = record({ factory: { mode: 'raw', address: OTHER }, guardian: OTHER });
    await assert.rejects(deploySuiteV5(env, cfg, rec, save), want);
  });
});
