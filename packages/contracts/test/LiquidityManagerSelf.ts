import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, type Address } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, controller, sink] = await viem.getWalletClients();

describe('LiquidityManager self-reference', () => {
  it('refuses itself as controller or sink, so tranches cannot brick or trap', async () => {
    const drive = await viem.deployContract('MockToken');
    const args = (controller_: Address, sink_: Address) => [
      drive.address, controller_, sink_, 0n, [1n, 1n, 1n, 1n], [0n, 1n, 2n, 3n], [drive.address],
    ] as const;
    // the address the next deploy from the deployer will land at
    const next = async () => getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    // itself as controller could never call `release`; itself as sink would trap
    // every released tranche in the manager.
    await assert.rejects(
      viem.deployContract('LiquidityManager', args(await next(), sink!.account.address)), /ZeroAddress/);
    await assert.rejects(
      viem.deployContract('LiquidityManager', args(controller!.account.address, await next())), /ZeroAddress/);
    const manager = await viem.deployContract(
      'LiquidityManager', args(controller!.account.address, sink!.account.address));
    assert.equal((await manager.read.sink()).toLowerCase(), sink!.account.address.toLowerCase());
  });
});
