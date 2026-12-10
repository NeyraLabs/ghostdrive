import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroHash } from 'viem';

const { viem } = await network.create();
const [payer, seller, vault] = await viem.getWalletClients();

async function router() {
  const token = await viem.deployContract('MockToken');
  const feeRouter = await viem.deployContract('FeeRouter', [vault!.account.address]);
  await token.write.mint([payer!.account.address, 10_000n]);
  await token.write.approve([feeRouter.address, 10_000n], { account: payer!.account });
  return { token, feeRouter };
}

describe('FeeRouter seller', () => {
  it('refuses itself as the seller instead of trapping the seller share', async () => {
    const { token, feeRouter } = await router();
    await assert.rejects(
      feeRouter.write.pay([token.address, feeRouter.address, 10_000n, zeroHash], { account: payer!.account }),
      /SelfSeller/,
    );
    // settle refuses before the EIP-3009 authorization is even presented, so it is not consumed
    await assert.rejects(
      feeRouter.write.settle(
        [token.address, payer!.account.address, feeRouter.address, 10_000n, zeroHash, zeroHash, 0n, 0n, 27, zeroHash, zeroHash],
        { account: payer!.account },
      ),
      /SelfSeller/,
    );
    assert.equal(await token.read.balanceOf([payer!.account.address]), 10_000n);
    assert.equal(await token.read.balanceOf([feeRouter.address]), 0n);
    assert.equal(await token.read.balanceOf([vault!.account.address]), 0n);
  });

  it('still splits a normal payment to the wei, keeping nothing', async () => {
    const { token, feeRouter } = await router();
    await feeRouter.write.pay([token.address, seller!.account.address, 10_000n, zeroHash], { account: payer!.account });
    assert.equal(await token.read.balanceOf([seller!.account.address]), 9_631n);
    assert.equal(await token.read.balanceOf([vault!.account.address]), 369n);
    assert.equal(await token.read.balanceOf([feeRouter.address]), 0n);
  });
});
