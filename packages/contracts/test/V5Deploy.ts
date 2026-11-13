import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { encodeDeployData, getAddress, keccak256, parseEther, stringToHex, toHex, type Address, type Hex } from 'viem';
import { readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/registry-v2-checkpoints.json', import.meta.url), 'utf8')) as { vkHash: Hex; committeeHash: Hex };

/* eslint-disable @typescript-eslint/no-explicit-any */
const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const W = (await viem.getWalletClients()) as any[];
const [deployer, other, e1, e2, e3, publisher] = W;
const as = (w: any) => ({ account: w.account });
const addr = (w: any): Address => getAddress(w.account.address);
const HOUR = 3600n;

/** Deploys `name` through the CREATE2 factory, the way suite v5 reaches its vanity addresses. */
async function viaFactory(factory: any, name: string, args: unknown[], salt: Hex): Promise<any> {
  const artifact = await (await import('hardhat')).artifacts.readArtifact(name);
  const initCode = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode as Hex, args });
  const at = await factory.read.addressOf([salt, keccak256(initCode)]);
  const hash = await factory.write.deploy([salt, initCode], as(deployer));
  await publicClient.waitForTransactionReceipt({ hash });
  return viem.getContractAt(name as any, at);
}

describe('v5: contracts deployed by a CREATE2 factory keep their roles', () => {
  it('Genesis: the named distributor distributes, not the factory or anyone else', async () => {
    const factory = await viem.deployContract('Create2Deployer');
    const total = parseEther('369');
    const genesis = await viaFactory(factory, 'Genesis', [[stringToHex('a', { size: 32 })], [total], total, addr(deployer)], toHex(1, { size: 32 }));
    assert.equal(getAddress(await genesis.read.distributor()), addr(deployer));
    const token = await viem.deployContract('MockToken');
    await token.write.mint([genesis.address, total]);
    await assert.rejects(genesis.write.distribute([token.address, [addr(other)]], as(other)), /NotDistributor/);
    await genesis.write.distribute([token.address, [addr(other)]], as(deployer));
    assert.equal(await token.read.balanceOf([addr(other)]), total);
  });

  it('StakingVault: the named setup account names the first slashers once', async () => {
    const factory = await viem.deployContract('Create2Deployer');
    const drive = await viem.deployContract('MockToken');
    const staking = await viaFactory(factory, 'StakingVault', [
      drive.address, addr(other), addr(other), [], [HOUR, 90n * 86_400n, parseEther('369'), parseEther('369000')], 369n * HOUR,
      parseEther('3690'), parseEther('36900'), addr(deployer),
    ], toHex(2, { size: 32 }));
    assert.equal(getAddress(await staking.read.setup()), addr(deployer));
    await assert.rejects(staking.write.finishSetup([[addr(e1)]], as(other)), /NotController/);
    await staking.write.finishSetup([[addr(e1)]], as(deployer));
    assert.equal(await staking.read.isSlasher([addr(e1)]), true);
  });

  it('RegistryAnchor: the named admin sets publishers', async () => {
    const factory = await viem.deployContract('Create2Deployer');
    const anchor = await viaFactory(factory, 'RegistryAnchor', [
      fixture.vkHash, fixture.committeeHash, [addr(e1), addr(e2), addr(e3)], 2n, 1n, addr(deployer),
    ], toHex(3, { size: 32 }));
    assert.equal(getAddress(await anchor.read.admin()), addr(deployer));
    await assert.rejects(anchor.write.setPublisher([addr(publisher), true], as(other)), /NotAdmin|0x7bfa4b9f/);
    await anchor.write.setPublisher([addr(publisher), true], as(deployer));
  });
});
