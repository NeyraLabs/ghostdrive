import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, type Hex } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, distributor] = await viem.getWalletClients();
const LABEL = `0x${'11'.repeat(32)}` as Hex;

describe('Genesis distributor', () => {
  it('refuses itself as distributor, so the whole supply cannot be locked here', async () => {
    // the address the next deploy from the deployer will land at
    const self = getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    // `distribute` is distributor-only and Genesis never calls itself, so this deploy
    // would leave nobody able to move the supply out.
    await assert.rejects(
      viem.deployContract('Genesis', [[LABEL], [1_000n], 1_000n, self]), /BadRecipients/);
    const genesis = await viem.deployContract('Genesis', [[LABEL], [1_000n], 1_000n, distributor!.account.address]);
    assert.equal((await genesis.read.distributor()).toLowerCase(), distributor!.account.address.toLowerCase());
  });
});
