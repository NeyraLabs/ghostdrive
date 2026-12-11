import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { deploySuite } from '../scripts/lib/suite.ts';
import { deploySuiteV4 } from '../scripts/lib/suiteV4.ts';
import { deploySuiteV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ME = '0x0000000000000000000000000000000000000001' as Address;
const OTHER = '0x0000000000000000000000000000000000000002' as Address;
const HASH = `0x${'11'.repeat(32)}` as const;
// The record names another chain than the config, and the connection is to the record's chain: the old
// checks (config hash, deployer, connected chain = record chain) all passed and the deploy proceeded
// with a config made for a different chain.
const record = (extra: Record<string, unknown> = {}) => ({
  chainId: 84532, configHash: HASH, profile: 'test', timing: 'test', deployer: ME, start: 1n,
  contracts: {}, steps: {}, ...extra,
}) as any;
const env = {
  viem: { getContractAt: async () => { throw new Error('must not touch the chain'); } },
  publicClient: { getChainId: async () => 84532, getCode: async () => { throw new Error('must not touch the chain'); } },
  deployer: { account: { address: ME } },
  artifacts: { readArtifact: async () => { throw new Error('must not deploy'); } },
} as any;
const save = () => undefined;
const want = /the record is for chain 84532, the config is for 31337/;

describe('deployment record chain', () => {
  it('deploySuite refuses a record for another chain than the config', async () => {
    const cfg = {
      chainId: 31337, hash: HASH, profile: 'test', timingProfile: 'test', earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, devInfra: 0n, community: 0n, treasury: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuite(env, cfg, record(), save), want);
  });
  it('deploySuiteV4 refuses a record for another chain than the config', async () => {
    const cfg = {
      hash: HASH, base: { chainId: 31337, timingProfile: 'test' }, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, city: 0n, community: 0n, devInfra: 0n, treasury: 0n, liquidity: 0n, earlyContributors: 0n },
    } as any;
    await assert.rejects(deploySuiteV4(env, cfg, record(), save), want);
  });
  it('deploySuiteV5 refuses a record for another chain than the config', async () => {
    const cfg = {
      hash: HASH, profile: 'v5', base: { chainId: 31337, timingProfile: 'test' }, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, community: 0n, faucet: 0n, liquidity: 0n, treasury: 0n, devInfra: 0n, earlyContributors: 0n },
    } as any;
    const rec = record({ factory: { mode: 'raw', address: OTHER }, guardian: OTHER });
    await assert.rejects(deploySuiteV5(env, cfg, rec, save), want);
  });
});
