import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, genesis] = await viem.getWalletClients();

describe('TestDRIVE self-reference', () => {
  it('refuses itself as genesis, so the whole supply cannot be trapped', async () => {
    // the address the next deploy from the deployer will land at
    const self = getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    await assert.rejects(viem.deployContract('TestDRIVE', [self]), /ZeroAddress/);
    const token = await viem.deployContract('TestDRIVE', [genesis!.account.address]);
    assert.equal(await token.read.balanceOf([genesis!.account.address]), await token.read.SUPPLY());
  });
});
