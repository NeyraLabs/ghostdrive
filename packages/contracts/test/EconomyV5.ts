import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { artifacts, network } from 'hardhat';
import { getAddress, parseEther, type Address } from 'viem';
import { SUPPLY } from '../scripts/lib/config.ts';
import { readFileSync } from 'node:fs';
import { loadSuiteConfigV5, type V5File } from '../scripts/lib/configV5.ts';
import { checkSuiteV5, deploySuiteV5, newRecordV5 } from '../scripts/lib/suiteV5.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem, publicClient: _pc } = await network.create().then(async (n) => ({ viem: n.viem, publicClient: await n.viem.getPublicClient() }));
const publicClient = _pc;
const chainId = await publicClient.getChainId();
const W = (await viem.getWalletClients()) as any[];
const [deployer, safe, ev1, ev2, ev3, alice, bob] = W;
const addr = (w: any): Address => getAddress(w.account.address);
const as = (w: any) => ({ account: w.account });

describe('suite v5 on the deploy script', () => {
  it('the v5 suite config refuses a repeated CreateX, Safe or pool address', () => {
    const v5 = JSON.parse(readFileSync(new URL('../config/v5.json', import.meta.url), 'utf8')) as V5File;
    // Eight different contracts: a repeat sends one contract's calls to another. Case variants repeat too.
    for (const mutate of [
      (v: V5File) => { v.pool.positionManager = v.pool.factory.toLowerCase(); },
      (v: V5File) => { v.safe.singletonL2 = v.safe.proxyFactory; },
      (v: V5File) => { v.createX = v.safe.multiSendCallOnly; },
      (v: V5File) => { v.pool.weth = v.pool.factory; },
    ]) {
      const bad = structuredClone(v5);
      mutate(bad);
      assert.throws(() => loadSuiteConfigV5({ v5: bad }), /duplicates/);
    }
    assert.ok(loadSuiteConfigV5({ v5 }).pool.factory);
  });

  it('every contract lands at a vanity address, the table holds, the float sits with the Safe, the faucet drips 36.9', async () => {
    const cfg = loadSuiteConfigV5({
      chainId,
      roles: { guardian: addr(safe), communityPublisher: addr(safe), evaluators: [addr(ev1), addr(ev2), addr(ev3)], threshold: 2 },
      earlyContributors: [{ beneficiary: addr(alice), parts: 1 }],
      registry: null,
      drandBlockSeconds: 0,
    });
    const c = { ...cfg, vanity: { prefix: '369', suffix: '' } }; // three nibbles keep the test quick; Base Sepolia mines six
    const factory = await viem.deployContract('Create2Deployer');
    let rec = newRecordV5(c, addr(deployer), { mode: 'raw', address: factory.address }, addr(safe));
    const env = { viem, publicClient, deployer, artifacts };
    const s = await deploySuiteV5(env, c, rec, (x) => { rec = x; });
    const checks = await checkSuiteV5(env, c, s, rec);
    assert.deepEqual(checks.filter((x) => !x.ok), []);
    assert.equal(await s.token.read.totalSupply(), SUPPLY);
    assert.ok(Object.values(rec.contracts).every((x) => x.address.toLowerCase().startsWith('0x369')));

    // the float: exactly 1% with the Safe, which seeds the pool
    assert.equal(await s.token.read.balanceOf([addr(safe)]), parseEther('3690000'));
    // mining: 90% in two vaults on the 369-year curve
    assert.equal((await s.utilityMining.read.reserve()) + (await s.knowledgeMining.read.reserve()), parseEther('332100000'));
    // the faucet: 36.9 a day per wallet, from its own 1%
    await s.faucet.write.drip(as(bob));
    assert.equal(await s.token.read.balanceOf([addr(bob)]), parseEther('36.9'));
    await assert.rejects(s.faucet.write.drip(as(bob)), /TooSoon/);
    assert.equal(await s.token.read.balanceOf([s.faucet.address]), parseEther('3690000') - parseEther('36.9'));
  });
});
