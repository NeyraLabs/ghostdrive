import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getAddress, type Address } from 'viem';
import { loadSuiteConfig } from '../scripts/lib/config.ts';
import { loadSuiteConfigV4 } from '../scripts/lib/configV4.ts';
import { deploySuite, newRecord, sameDeployedBytecode } from '../scripts/lib/suite.ts';
import { deploySuiteV4, newRecordV4 } from '../scripts/lib/suiteV4.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */

// Genesis as compiled, with one immutable word (bytes 2..34) filled in at deployment.
const GENESIS_CODE = `0x6000${'11'.repeat(32)}6001`;
const FOREIGN_CODE = `0x6000${'22'.repeat(32)}6002`; // same length, different contract
const artifacts = {
  readArtifact: async () => ({
    deployedBytecode: `0x6000${'00'.repeat(32)}6001`,
    immutableReferences: { '1': [{ start: 2, length: 32 }] },
  }),
};
const DEPLOYER = getAddress('0x1111111111111111111111111111111111111111');
const FOREIGN = getAddress('0x2222222222222222222222222222222222222222');

function env(getCode: (address: Address) => Promise<string>, extra: Record<string, unknown> = {}): any {
  return {
    viem: {
      getContractAt: async () => { throw new Error('getContractAt must not be reached for foreign code'); },
      ...extra,
    },
    publicClient: {
      getChainId: async () => 31337,
      getCode: ({ address }: { address: Address }) => getCode(address),
      getTransactionCount: async () => 0,
    },
    deployer: { account: { address: DEPLOYER } },
    artifacts,
  };
}

describe('suite bytecode adoption', () => {
  it('sameDeployedBytecode masks immutables and nothing else', () => {
    const artifact = { deployedBytecode: `0x6000${'00'.repeat(32)}6001`, immutableReferences: { '1': [{ start: 2, length: 32 }] } };
    assert.equal(sameDeployedBytecode(GENESIS_CODE, artifact), true);
    assert.equal(sameDeployedBytecode(FOREIGN_CODE, artifact), false);
    assert.equal(sameDeployedBytecode('0x6000', artifact), false);
  });

  it('a recorded contract holding foreign bytecode is refused, not adopted', async () => {
    const cfg = loadSuiteConfig({ chainId: 31337, registry: null });
    const record = newRecord(cfg, DEPLOYER);
    record.start = 1_700_000_000n;
    record.contracts.genesis = { name: 'Genesis', address: FOREIGN, args: [], tx: null, block: null, gasUsed: null };
    await assert.rejects(deploySuite(env(async () => FOREIGN_CODE), cfg, record, () => undefined), /does not hold Genesis bytecode/);
  });

  it('recovery after an RPC error does not adopt foreign bytecode at the predicted CREATE address', async () => {
    const cfg = loadSuiteConfig({ chainId: 31337, registry: null });
    const record = newRecord(cfg, DEPLOYER);
    record.start = 1_700_000_000n;
    const e = env(async () => FOREIGN_CODE, {
      sendDeploymentTransaction: async () => { throw new Error('rpc lost the deployment'); },
    });
    await assert.rejects(deploySuite(e, cfg, record, () => undefined), /does not hold Genesis bytecode/);
    assert.equal(record.contracts.genesis, undefined);
  });

  it('a recorded v4 contract holding foreign bytecode is refused, not adopted', async () => {
    const cfg = loadSuiteConfigV4({ chainId: 31337, registry: null });
    const record = newRecordV4(cfg, DEPLOYER);
    record.start = 1_700_000_000n;
    record.contracts.genesis = { name: 'Genesis', address: FOREIGN, args: [], tx: null, block: null, gasUsed: null };
    await assert.rejects(deploySuiteV4(env(async () => FOREIGN_CODE), cfg, record, () => undefined), /does not hold Genesis bytecode/);
  });
});
