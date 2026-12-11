import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { deploySuiteV4 } from '../scripts/lib/suiteV4.ts';
import { deploySuiteV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ME = '0x0000000000000000000000000000000000000001' as Address;
const OTHER = '0x0000000000000000000000000000000000000002' as Address;
const HASH = `0x${'11'.repeat(32)}` as const;
const TX = `0x${'ab'.repeat(32)}` as const;
const record = (extra: Record<string, unknown> = {}) => ({
  chainId: 31337, configHash: HASH, profile: 'test', timing: 'test', deployer: ME,
  start: 1_700_000_000n, contracts: {}, steps: {}, ...extra,
}) as any;
const base = { chainId: 31337, timingProfile: 'test' };

describe('landed deployment recording', () => {
  it('v4: a genesis whose receipt landed is recorded even when the getContractAt read-back lags', async () => {
    const cfg = {
      hash: HASH, base, earlyContributors: [],
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, city: 0n, community: 0n, devInfra: 0n, treasury: 0n, liquidity: 0n, earlyContributors: 0n },
    } as any;
    const env = {
      viem: {
        sendDeploymentTransaction: async () => {
          const e = new Error('lost') as any;
          e.shortMessage = `Transaction with hash "${TX}" could not be found`;
          throw e;
        },
        getContractAt: async () => { throw new Error('readback lag'); },
      },
      publicClient: {
        getChainId: async () => 31337,
        getCode: async () => '0x1234',
        waitForTransactionReceipt: async () => ({ status: 'success', blockNumber: 1n, gasUsed: 1n, contractAddress: OTHER }),
        getBlock: async () => ({ timestamp: 1_700_000_000n }),
      },
      deployer: { account: { address: ME } },
    } as any;
    const rec = record();
    let saved: any = null;
    await assert.rejects(deploySuiteV4(env, cfg, rec, (r: any) => { saved = r.contracts; }), /readback lag/);
    // Recorded and saved before the read-back, so a resume reuses it instead of deploying a second genesis.
    assert.equal(rec.contracts.genesis.address, OTHER);
    assert.equal(saved.genesis.address, OTHER);
  });

  it('v5: a genesis whose receipt landed is recorded even when the getCode read-back still answers 0x', async () => {
    const cfg = {
      hash: HASH, profile: 'v5', base, earlyContributors: [], vanity: { prefix: '', suffix: '' },
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, community: 0n, faucet: 0n, liquidity: 0n, treasury: 0n, devInfra: 0n, earlyContributors: 0n },
    } as any;
    const env = {
      viem: { getContractAt: async (_name: string, address: string) => ({ address }) },
      publicClient: {
        getChainId: async () => 31337,
        getCode: async () => '0x', // nothing there before the deploy, and the lagging RPC still says so after it
        waitForTransactionReceipt: async () => ({ status: 'success', blockNumber: 1n, gasUsed: 1n }),
        getBlock: async () => ({ timestamp: 1_700_000_000n }),
      },
      deployer: { account: { address: ME }, chain: undefined, writeContract: async () => TX },
      artifacts: {
        readArtifact: async () => ({
          abi: [{ type: 'constructor', inputs: [{ type: 'bytes32[]' }, { type: 'uint256[]' }, { type: 'uint256' }, { type: 'address' }] }],
          bytecode: '0x6000',
        }),
      },
    } as any;
    const rec = record({ factory: { mode: 'raw', address: OTHER }, guardian: OTHER });
    let saved: any = null;
    await assert.rejects(deploySuiteV5(env, cfg, rec, (r: any) => { saved = r.contracts; }), /no code at the mined address/);
    // Recorded and saved before the read-back, so a resume reuses it instead of mining a second genesis.
    assert.ok(rec.contracts.genesis);
    assert.equal(saved.genesis.address, rec.contracts.genesis.address);
  });
});
