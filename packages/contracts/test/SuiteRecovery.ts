import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { deploySuite } from '../scripts/lib/suite.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ME = '0x0000000000000000000000000000000000000001' as Address;
const OTHER = '0x0000000000000000000000000000000000000002' as Address;
const HASH = `0x${'11'.repeat(32)}` as const;
const TX = `0x${'ab'.repeat(32)}` as const;
let addrN = 16;
const handle = () => ({
  address: `0x${(addrN++).toString(16).padStart(40, '0')}`,
  write: new Proxy({}, { get: () => async () => TX }),
});

describe('suite deployment recovery', () => {
  it('keeps polling for the landed contract when getCode itself fails on the lagging RPC', async () => {
    const cfg = {
      chainId: 31337, hash: HASH, profile: 'test', timingProfile: 'test',
      t: {
        miningChallengeWindow: 1, waveLength: 1, waveChallengeWindow: 1, devCliff: 1, devDuration: 1,
        treasuryPeriod: 1, ecCliff: 1, ecDuration: 1, votingDelay: 1, votingPeriod: 1,
        timelockDelay: 1, highRiskExtraDelay: 1, unbondingSeconds: 1,
      },
      amounts: { utilityMining: SUPPLY, knowledgeMining: 0n, devInfra: 0n, community: 0n, treasury: 0n, earlyContributors: 0n },
      guardian: OTHER, communityPublisher: OTHER, evaluators: [ME], threshold: 1n, earlyContributors: [],
      proposalThreshold: 1n, quorumBps: 1n, treasuryPeriodCap: 1n,
      market: { token: 'drive', minStake: 1n, slashBps: 1, drandBlockSeconds: 0n },
    } as any;
    const record = {
      chainId: 31337, configHash: HASH, profile: 'test', timing: 'test', deployer: ME,
      start: 1_700_000_000n, contracts: {}, steps: {},
    } as any;
    let sends = 0;
    let codes = 0;
    const env = {
      viem: {
        // The genesis deployment is accepted, then the RPC loses it; every later deployment is fine.
        sendDeploymentTransaction: async () => {
          if (++sends === 1) throw new Error('rpc lost the deployment');
          return { contract: handle(), deploymentTransaction: { hash: TX } };
        },
        getContractAt: async (_name: string, address: string) => ({ ...handle(), address }),
      },
      publicClient: {
        getChainId: async () => 31337,
        getTransactionCount: async () => 7,
        // The first recovery read fails the same way; the code is there on the next poll.
        getCode: async () => { if (++codes === 1) throw new Error('getCode rpc error'); return '0x1234'; },
        waitForTransactionReceipt: async () => ({ status: 'success', blockNumber: 1n, gasUsed: 1n }),
        getBlock: async () => ({ timestamp: 1_700_000_000n }),
      },
      deployer: { account: { address: ME } },
    } as any;
    await deploySuite(env, cfg, record, () => undefined);
    assert.equal(record.contracts.genesis.recovered, true);
  });
});
