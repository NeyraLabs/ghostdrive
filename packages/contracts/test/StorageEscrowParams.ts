import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { network } from 'hardhat';
import { zeroAddress, zeroHash } from 'viem';

const { viem } = await network.create();
const [, provider] = await viem.getWalletClients();
const ROOT = `0x${'11'.repeat(32)}` as const;

describe('StorageEscrow deal parameters', () => {
  it('refuses a zero root or a zero token before a provider can accept and stake', async () => {
    const escrow = await viem.deployContract('StorageEscrow', [0n, zeroAddress, zeroAddress]);
    const token = await viem.deployContract('MockToken');
    // A zero root can never be proved against: the provider would miss two epochs it cannot win
    // and lose its stake to the owner. A zero token can never pay anyone.
    await assert.rejects(escrow.write.createDeal([
      provider!.account.address, token.address, zeroHash, 1n, 2n, 10n, 0n, 50n, 2,
    ]), /BadParams/);
    await assert.rejects(escrow.write.createDeal([
      provider!.account.address, zeroAddress, ROOT, 1n, 2n, 10n, 0n, 50n, 2,
    ]), /BadParams/);
    assert.equal(await escrow.read.dealCount(), 0n);
    await escrow.write.createDeal([provider!.account.address, token.address, ROOT, 1n, 2n, 10n, 0n, 50n, 2]);
    assert.equal(await escrow.read.dealCount(), 1n);
  });
});
