import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { artifacts, network } from 'hardhat';
import { getAddress, parseEther, zeroAddress, type Address } from 'viem';
import { SUPPLY, type TestnetFile } from '../scripts/lib/config.ts';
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
  it('the suite config refuses a zero guardian, publisher, evaluator or registry publisher, none of which could ever act', () => {
    assert.throws(() => loadSuiteConfigV5({ roles: { guardian: zeroAddress } }), /guardian must not be the zero address/);
    assert.throws(() => loadSuiteConfigV5({ roles: { communityPublisher: zeroAddress } }), /communityPublisher must not be the zero address/);
    const net = JSON.parse(readFileSync(new URL('../config/testnet.json', import.meta.url), 'utf8')) as TestnetFile;
    const evaluators = [zeroAddress, ...net.roles.evaluators.slice(1)] as Address[];
    assert.throws(() => loadSuiteConfigV5({ roles: { evaluators } }), /evaluator must not be the zero address/);
    const registry = { ...net.registry!, publishers: [zeroAddress, ...net.registry!.publishers.slice(1)] };
    assert.throws(() => loadSuiteConfigV5({ testnet: { ...net, registry } }), /registry publisher must not be the zero address/);
    const roles = { ...net.roles, expectedDeployer: zeroAddress };
    assert.throws(() => loadSuiteConfigV5({ testnet: { ...net, roles } }), /expectedDeployer must not be the zero address/);
    assert.ok(loadSuiteConfigV5({ testnet: structuredClone(net) }).hash);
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
