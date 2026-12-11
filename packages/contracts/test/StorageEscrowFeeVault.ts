import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { getContractAddress, zeroAddress } from 'viem';

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer, feeVault] = await viem.getWalletClients();

describe('StorageEscrow fee vault', () => {
  it('refuses itself as the fee vault, so epoch fees cannot be trapped here', async () => {
    // the address the next deploy from the deployer will land at
    const self = getContractAddress({
      from: deployer!.account.address,
      nonce: BigInt(await publicClient.getTransactionCount({ address: deployer!.account.address })),
    });
    // The fee is transferred straight to FEE_VAULT and never credited in `owed`,
    // so paying it to the escrow itself would strand it with no way out.
    await assert.rejects(
      viem.deployContract('StorageEscrow', [0n, zeroAddress, self]), /BadParams/);
    // zero (no fee, suites before v4) and a real fee vault both still deploy
    await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, feeVault!.account.address]);
    assert.equal((await escrow.read.FEE_VAULT()).toLowerCase(), feeVault!.account.address.toLowerCase());
  });
});
