import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, feeVault] = await viem.getWalletClients();

describe('FeeRouter fee vault', () => {
  it('refuses itself as the fee vault, so the 3.69% fee cannot be trapped in the router', async () => {
    // the address the next deploy from the deployer will land at
    const self = getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    // `_split` pays the fee to `feeVault` and the router has no way to move tokens
    // back out, so itself as the vault would strand every fee it ever took.
    await assert.rejects(viem.deployContract('FeeRouter', [self]), /ZeroAddress/);
    const router = await viem.deployContract('FeeRouter', [feeVault!.account.address]);
    assert.equal((await router.read.feeVault()).toLowerCase(), feeVault!.account.address.toLowerCase());
  });
});
