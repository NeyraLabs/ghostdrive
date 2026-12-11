import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getAddress } from 'viem';
import { loadSuiteConfigV5 } from '../scripts/lib/configV5.ts';
import { deploySuiteV5, newRecordV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

const DEPLOYER = getAddress('0x1111111111111111111111111111111111111111');
const GUARDIAN = getAddress('0x3333333333333333333333333333333333333333');
const FOREIGN = getAddress('0x2222222222222222222222222222222222222222');
const FACTORY = getAddress('0x4444444444444444444444444444444444444444');
// Genesis constructor, so encodeDeployData can build the init code the address must reproduce from.
const GENESIS_ABI = [{
  type: 'constructor',
  inputs: [
    { name: 'labels_', type: 'bytes32[]' }, { name: 'amounts_', type: 'uint256[]' },
    { name: 'total_', type: 'uint256' }, { name: 'distributor_', type: 'address' },
  ],
}] as const;

function env(): any {
  return {
    viem: { getContractAt: async () => { throw new Error('getContractAt must not be reached for a foreign recorded address'); } },
    publicClient: {
      getChainId: async () => 31337,
      getCode: async () => '0x6000', // some contract is there; that alone used to be enough to adopt it
    },
    deployer: { account: { address: DEPLOYER } },
    artifacts: { readArtifact: async () => ({ abi: GENESIS_ABI, bytecode: '0x6000' }) },
  };
}

function recordWith(genesis: Record<string, unknown>): any {
  const cfg = loadSuiteConfigV5({ chainId: 31337, registry: null });
  const record: any = newRecordV5(cfg, DEPLOYER, { mode: 'raw', address: FACTORY }, GUARDIAN);
  record.start = 1_700_000_000n;
  record.contracts.genesis = { name: 'Genesis', address: FOREIGN, args: [], tx: null, block: null, gasUsed: null, ...genesis };
  return { cfg, record };
}

describe('suite v5 recorded address', () => {
  it('refuses a recorded address that does not reproduce from factory, salt and init code', async () => {
    const { cfg, record } = recordWith({ salt: `0x${'00'.repeat(31)}01` });
    await assert.rejects(deploySuiteV5(env(), cfg, record, () => undefined), /does not reproduce/);
  });

  it('refuses a recorded contract with no CREATE2 salt to reproduce from', async () => {
    const { cfg, record } = recordWith({});
    await assert.rejects(deploySuiteV5(env(), cfg, record, () => undefined), /no CREATE2 salt/);
  });
});
