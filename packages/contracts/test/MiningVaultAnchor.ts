import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, zeroAddress } from 'viem';
import { firstYearTable } from '../../protocol/src/emission.ts';

const { viem } = await network.create();
const [admin, guardian, alice] = await viem.getWalletClients();
const HOUR = 3600n;

async function predicted() {
  const publicClient = await viem.getPublicClient();
  const nonce = await publicClient.getTransactionCount({ address: admin!.account.address });
  return getContractAddress({ from: admin!.account.address, nonce: BigInt(nonce) });
}

describe('MiningVault registry anchor', () => {
  it('refuses itself as the anchor, at deploy and in setRegistryAnchor', async () => {
    const token = await viem.deployContract('MockToken');
    const table = firstYearTable(1_000n);
    // The vault has no latestHead, so bound to itself every proposal would revert for ever and the
    // reserve could never be paid out; the binding is one-way, so it must be refused up front.
    await assert.rejects(viem.deployContract('MiningVault', [
      token.address, table, 0n, HOUR, admin!.account.address, guardian!.account.address, [alice!.account.address], 1n, await predicted(),
    ]), /ZeroAddress/);
    await assert.rejects(viem.deployContract('MiningVaultV4', [
      token.address, table, 0n, HOUR, admin!.account.address, guardian!.account.address, [alice!.account.address], 1n, await predicted(), zeroAddress, 0n,
    ]), /ZeroAddress/);
    const vault = await viem.deployContract('MiningVault', [
      token.address, table, 0n, HOUR, admin!.account.address, guardian!.account.address, [alice!.account.address], 1n, zeroAddress,
    ]);
    await assert.rejects(vault.write.setRegistryAnchor([vault.address]), /ZeroAddress/);
    assert.equal(await vault.read.registryAnchor(), zeroAddress);
  });
});
