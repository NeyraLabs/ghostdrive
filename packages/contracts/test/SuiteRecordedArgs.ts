import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { deploySuite, sameArgs } from '../scripts/lib/suite.ts';
import { deploySuiteV4 } from '../scripts/lib/suiteV4.ts';
import { deploySuiteV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ME = '0x0000000000000000000000000000000000000001' as Address;
const OTHER = '0x0000000000000000000000000000000000000002' as Address;
const HASH = `0x${'11'.repeat(32)}` as const;
// A recorded genesis whose constructor args are not the ones this config deploys with. Code exists at the
// recorded address, so the old reuse rule (code only) adopted it and funded it from genesis.distribute.
const record = (extra: Record<string, unknown> = {}) => ({
  chainId: 31337, configHash: HASH, profile: 'test', timing: 'test', deployer: ME, start: 1n,
  contracts: { genesis: { name: 'Genesis', address: OTHER, args: [['0x00'], [1n], SUPPLY, ME], tx: null, block: null, gasUsed: null } },
  steps: {}, ...extra,
}) as any;
const env = {
  viem: { getContractAt: async () => { throw new Error('must not reuse the recorded contract'); } },
  publicClient: { getChainId: async () => 31337, getCode: async () => '0x1234' },
  deployer: { account: { address: ME } },
  artifacts: { readArtifact: async () => { throw new Error('must not deploy'); } },
} as any;
const save = () => undefined;

describe('recorded contract reuse', () => {
  it('sameArgs compares nested args and bigints, address case aside', () => {
    assert.equal(sameArgs(['0xAbC', [1n, 2]], ['0xabc', [1n, 2]]), true);
    assert.equal(sameArgs(['0xabc', [1n]], ['0xabc', [2n]]), false);
    assert.equal(sameArgs([1n], [1]), false);
  });
  it('deploySuite refuses a recorded genesis with different constructor args', async () => {
    const cfg = {
      chainId: 31337, hash: HASH, profile: 'test', timingProfile: 'test', earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, devInfra: 0n, community: 0n, treasury: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuite(env, cfg, record(), save), /different constructor args/);
  });
  it('deploySuiteV4 refuses a recorded genesis with different constructor args', async () => {
    const cfg = {
      hash: HASH, base: { chainId: 31337, timingProfile: 'test' }, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, city: 0n, community: 0n, devInfra: 0n, treasury: 0n, liquidity: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuiteV4(env, cfg, record(), save), /different constructor args/);
  });
  it('deploySuiteV5 refuses a recorded genesis with different constructor args', async () => {
    const cfg = {
      hash: HASH, profile: 'v5', base: { chainId: 31337, timingProfile: 'test' }, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, community: 0n, faucet: 0n, liquidity: 0n, treasury: 0n, devInfra: 0n, earlyContributors: 0n },
    } as any;
    const rec = record({ factory: { mode: 'raw', address: OTHER }, guardian: OTHER });
    await assert.rejects(deploySuiteV5(env, cfg, rec, save), /different constructor args/);
  });
});
