import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, type Address } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, alice, bob] = await viem.getWalletClients();
// the address the next deploy from the deployer will land at
const next = async () => getContractAddress({
  from: deployer!.account.address,
  nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
});

describe('LiquidityManager self-reference', () => {
  it('refuses itself as the DRIVE token or a wallet counter', async () => {
    const drive = await viem.deployContract('MockToken');
    const args = (drive_: Address, counters: Address[]) => [
      drive_, alice!.account.address, bob!.account.address, 0n,
      [1n, 1n, 1n, 1n], [0n, 1n, 2n, 3n], counters,
    ] as const;
    // itself as token: release reads balanceOf from a contract with no ERC20 surface.
    await assert.rejects(
      viem.deployContract('LiquidityManager', args(await next(), [drive.address])), /ZeroAddress/);
    // itself as a counter: wallets() calls distinctWallets on a contract without it,
    // so status/release revert and no tranche can ever move.
    await assert.rejects(
      viem.deployContract('LiquidityManager', args(drive.address, [await next()])), /ZeroAddress/);
    const manager = await viem.deployContract('LiquidityManager', args(drive.address, [drive.address]));
    assert.equal((await manager.read.drive()).toLowerCase(), drive.address.toLowerCase());
  });
});
