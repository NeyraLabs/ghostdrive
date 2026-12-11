import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { artifacts, network } from 'hardhat';
import { getAddress, parseEther, type Address } from 'viem';
import { loadSuiteConfig, SUPPLY, type TestnetFile } from '../scripts/lib/config.ts';
import { loadSuiteConfigV5 } from '../scripts/lib/configV5.ts';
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

describe('suite config timings', () => {
  it('refuses a negative, fractional or missing timing instead of failing mid-deploy', () => {
    const net = JSON.parse(readFileSync(new URL('../config/testnet.json', import.meta.url), 'utf8')) as TestnetFile;
    // Each of these is a duration in seconds for a uint constructor argument; the loader used to accept them all.
    for (const mutate of [
      (t: Record<string, unknown>) => { t.votingPeriod = -3600; },
      (t: Record<string, unknown>) => { t.timelockDelay = 1.5; },
      (t: Record<string, unknown>) => { delete t.unbondingSeconds; },
    ]) {
      const testnet = structuredClone(net);
      mutate(testnet.timings[testnet.timing] as unknown as Record<string, unknown>);
      assert.throws(() => loadSuiteConfig({ testnet }), /must be a non-negative integer number of seconds/);
    }
    assert.ok(loadSuiteConfig({ testnet: structuredClone(net) }).t.votingPeriod > 0);
  });
});
