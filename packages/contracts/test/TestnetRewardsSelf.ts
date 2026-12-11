import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, type Address } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, owner, awarder] = await viem.getWalletClients();

describe('TestnetRewards self-reference', () => {
  it('refuses itself as token, owner or awarder, and as a later awarder', async () => {
    const token = await viem.deployContract('MockToken');
    const args = (token_: Address, owner_: Address, awarder_: Address) =>
      [token_, owner_, awarder_] as const;
    // the address the next deploy from the deployer will land at
    const next = async () => getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    await assert.rejects(
      viem.deployContract('TestnetRewards', args(await next(), owner!.account.address, awarder!.account.address)),
      /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('TestnetRewards', args(token.address, await next(), awarder!.account.address)),
      /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('TestnetRewards', args(token.address, owner!.account.address, await next())),
      /ZeroAddress/);
    const rewards = await viem.deployContract(
      'TestnetRewards', args(token.address, owner!.account.address, awarder!.account.address));
    assert.equal((await rewards.read.awarder()).toLowerCase(), awarder!.account.address.toLowerCase());
    await assert.rejects(
      rewards.write.setAwarder([rewards.address], { account: owner!.account }),
      /ZeroAddress/);
  });
});
