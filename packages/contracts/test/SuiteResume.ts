import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { artifacts, network } from 'hardhat';
import { getAddress, zeroAddress, type Address } from 'viem';
import { loadSuiteConfigV5 } from '../scripts/lib/configV5.ts';
import { deploySuiteV5, newRecordV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, publicClient: _pc } = await network.create().then(async (n) => ({ viem: n.viem, publicClient: await n.viem.getPublicClient() }));
const publicClient = _pc;
const chainId = await publicClient.getChainId();
const W = (await viem.getWalletClients()) as any[];
const [deployer, safe, ev1, ev2, ev3, alice] = W;
const addr = (w: any): Address => getAddress(w.account.address);

describe('suite v5 resume', () => {
  it('a resume after genesis.distribute and staking.finishSetup landed but were not recorded does not resend them', async () => {
    const cfg = loadSuiteConfigV5({
      chainId,
      roles: { guardian: addr(safe), communityPublisher: addr(safe), evaluators: [addr(ev1), addr(ev2), addr(ev3)], threshold: 2 },
      earlyContributors: [{ beneficiary: addr(alice), parts: 1 }],
      registry: null,
      drandBlockSeconds: 0,
    });
    const c = { ...cfg, vanity: { prefix: '369', suffix: '' } };
    const factory = await viem.deployContract('Create2Deployer');
    let rec = newRecordV5(c, addr(deployer), { mode: 'raw', address: factory.address }, addr(safe));
    const env = { viem, publicClient, deployer, artifacts };
    const s = await deploySuiteV5(env, c, rec, (x) => { rec = x; });
    assert.equal(await s.genesis.read.done(), true);
    assert.equal(await s.staking.read.setup(), zeroAddress);

    // The run stopped after those one-shot transactions landed, before the record was saved. Both calls clear
    // their caller (distributor / setup), so resending either reverts; the resume must ask the chain instead.
    delete rec.steps['genesis.distribute'];
    delete rec.steps['staking.finishSetup'];
    const again = await deploySuiteV5(env, c, rec, (x) => { rec = x; });
    assert.equal(await again.genesis.read.done(), true);
    assert.equal(await again.staking.read.setup(), zeroAddress);
  });
});
